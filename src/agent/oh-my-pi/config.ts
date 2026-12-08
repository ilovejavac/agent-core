import type {AgentSession} from "@oh-my-pi/pi-coding-agent/session/agent-session"
import type {ModelRegistry} from "@oh-my-pi/pi-coding-agent/config/model-registry"
import type {Model} from "@oh-my-pi/pi-ai"
import type {TurnConfig, TurnCredentials} from "../../model.ts"
import {GATEWAY_PROVIDER_PREFIX, narrowerLimit, pickCatalogModel, pickTurnModel} from "./model-selection.ts"
import {thinkingLevels} from "./thinking.ts"

type RuntimeKey = {provider: string, apiKey: string, previous?: string}

const runtimeKeys = new WeakMap<AgentSession, RuntimeKey>()

export type ResolvedTurnModel = {
    model: Model
    baseUrl?: string
    apiKey?: string
}

export function resolveTurnModel(
    registry: ModelRegistry,
    setting: TurnConfig,
    credentials: TurnCredentials,
): ResolvedTurnModel {
    const modelId = setting.model.trim()
    const baseUrl = setting.baseurl?.trim() || undefined
    const apiKey = credentials.apiKey?.trim() || undefined
    if (!modelId) throw new Error("模型名不能为空")
    if (baseUrl && (!apiKey || apiKey.startsWith("!"))) {
        throw new Error("自定义网关需要有效的 API Key")
    }

    const candidates = registry.getAll().filter(model =>
        model.id.toLowerCase() === modelId.toLowerCase()
        && !model.provider.startsWith(GATEWAY_PROVIDER_PREFIX)
    )
    const matching = candidates.filter(model => model.api === setting.protocol)
    if (!baseUrl && matching.length === 0) {
        throw new Error(`找不到与 ${setting.protocol}/${modelId} 匹配的模型`)
    }

    let model = baseUrl
        ? registerGateway(registry, setting, modelId, baseUrl, apiKey!,
            pickCatalogModel(matching.length ? matching : candidates, modelId))
        : apiKey
            ? pickCatalogModel(matching, modelId)!
            : pickTurnModel(matching, modelId, candidate => registry.hasConfiguredAuth(candidate))!

    requireEndpoint(registry, model)

    if (!baseUrl) {
        model = {
            ...model,
            contextWindow: narrowerLimit(setting.contextWindow, model.contextWindow),
            maxTokens: narrowerLimit(setting.maxTokens, model.maxTokens),
        }
    }

    return {model: withDeepseekStreamHealing(model), baseUrl, apiKey}
}

/** Model ids/names the DeepSeek DSML grammar belongs to. */
const DEEPSEEK_MODEL_NAME = /deepseek|dsml/iu

/**
 * Give DeepSeek-class models the DSML stream healer when they are served
 * through a custom gateway.
 *
 * `openai-responses` only heals leaked tool-call markup when
 * `compat.streamMarkupHealingPattern` says which grammar to expect. Gateway
 * models are registered from the caller's id alone (see {@link registerGateway}),
 * so the compat ended up empty for a gateway-served `deepseek-*` model while the
 * model's identity still said DeepSeek. omp then stripped the leaked envelope
 * instead of healing it, saw a turn with no calls, and nudged the model with a
 * prompt that spells out the envelope — which the model copied, producing more
 * leaked markup on every later turn.
 *
 * Declaring the dialect lets the provider heal a well-formed envelope into a
 * real call before the agent loop ever sees text.
 */
export function withDeepseekStreamHealing(model: Model): Model {
    const deepseek = model.identity?.class === "deepseek"
        || DEEPSEEK_MODEL_NAME.test(model.id)
        || DEEPSEEK_MODEL_NAME.test(model.name)
    if (!deepseek) return model
    // `compat` is a per-api union in which only the OpenAI shapes carry the pattern.
    const compat = model.compat as unknown as {streamMarkupHealingPattern?: string} | undefined
    if (compat?.streamMarkupHealingPattern === "dsml") return model
    return {
        ...model,
        compat: {...compat, streamMarkupHealingPattern: "dsml"} as unknown as Model["compat"],
    }
}

export async function applyTurnConfig(
    session: AgentSession, setting: TurnConfig, credentials: TurnCredentials,
): Promise<void> {
    const registry = session.modelRegistry
    const keys = registry.authStorage.keys
    const previous = runtimeKeys.get(session)
    restoreRuntimeKey(registry, previous)
    runtimeKeys.delete(session)

    try {
        const {model, baseUrl, apiKey} = resolveTurnModel(registry, setting, credentials)

        if (!baseUrl && apiKey) {
            const priorKey = keys.source(model.provider)?.kind === "runtime"
                ? await keys.peek(model.provider) : undefined
            keys.setRuntime(model.provider, apiKey)
            runtimeKeys.set(session, {provider: model.provider, apiKey, previous: priorKey})
        }

        await session.setModelTemporary(model, thinkingLevels[setting.thinkingLevel])
        session.setSteeringMode("all", false)
    } catch (error) {
        restoreRuntimeKey(registry, runtimeKeys.get(session))
        runtimeKeys.delete(session)
        if (previous) {
            keys.setRuntime(previous.provider, previous.apiKey)
            runtimeKeys.set(session, previous)
        }
        throw error
    }
}

function requireEndpoint(registry: ModelRegistry, model: Model): void {
    if (!model.baseUrl && !registry.getProviderBaseUrl(model.provider)) {
        throw new Error(`${model.provider}/${model.id} 没有默认接口地址，请通过 baseurl 指定端点`)
    }
}

const gatewayInputCache = new WeakMap<ModelRegistry, Map<string, ("text" | "image")[]>>()

/**
 * Capability fallback for a caller-supplied gateway model whose exact id is
 * absent from the catalog. Look up the same vendor family instead of assuming
 * text-only: `group/deepseek` has no exact row, while the DeepSeek family does
 * contain image-capable chat models. Non-chat rows (notably the `web/deepseek`
 * search entry, which has `supportsTools: false`) are never references.
 */
function gatewayInput(registry: ModelRegistry, modelId: string): ("text" | "image")[] {
    const family = modelId.split("/").pop()?.trim().toLowerCase().split(/[-.:]/)[0]
    if (!family) return ["text", "image"]
    const perRegistry = gatewayInputCache.get(registry) ?? new Map<string, ("text" | "image")[]>()
    gatewayInputCache.set(registry, perRegistry)
    const cached = perRegistry.get(family)
    if (cached) return [...cached]

    const candidates = registry.getAll().filter(model => {
        const kind = model.kind ?? "chat"
        if (kind !== "chat" && kind !== "tiny") return false
        if (model.api === "web-search") return false
        return (
            model.identity?.class === family
            || model.id.toLowerCase().split(/[/._:-]/).includes(family)
        )
    })
    // Weakest image-capable chat model in the family: cheapest, then smallest
    // context, then smallest output budget. Its existence is what matters here;
    // the gateway model inherits the multimodal input shape, not its limits.
    const imageBaseline = candidates
        .filter(model => model.input.includes("image"))
        .sort((left, right) =>
            (left.cost?.input ?? 0) - (right.cost?.input ?? 0)
            || (left.contextWindow ?? 0) - (right.contextWindow ?? 0)
            || (left.maxTokens ?? 0) - (right.maxTokens ?? 0))[0]
    const input: ("text" | "image")[] = candidates.length === 0 || imageBaseline
        ? ["text", "image"]
        : ["text"]
    perRegistry.set(family, input)
    return [...input]
}

function registerGateway(
    registry: ModelRegistry,
    setting: TurnConfig,
    modelId: string,
    baseUrl: string,
    apiKey: string,
    catalog?: Model,
): Model {
    const provider = `${GATEWAY_PROVIDER_PREFIX}${setting.protocol}`
    const input = gatewayInput(registry, modelId)
    registry.registerProvider(provider, {
        api: setting.protocol,
        baseUrl,
        apiKey,
        models: [{
            id: modelId,
            name: catalog?.name ?? modelId,
            input,
            contextWindow: narrowerLimit(setting.contextWindow, catalog?.contextWindow),
            maxTokens: narrowerLimit(setting.maxTokens, catalog?.maxTokens),
            // A caller-provided gateway model is selected for tool use; never let
            // id-based catalog inference downgrade it. omp's `auto` tool format
            // falls back to an owned dialect when `supportsTools` is false, which
            // withdraws the native tool schema and injects that dialect's raw
            // tool-call grammar into the system prompt. For an id like
            // `group/deepseek` that means DSML text instead of function calls.
            supportsTools: true,
            cost: catalog?.cost ?? {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
        }],
    })
    const model = registry.find(provider, modelId)
    if (!model) throw new Error(`找不到模型：${provider}/${modelId}`)
    return model
}

function restoreRuntimeKey(registry: ModelRegistry, key?: RuntimeKey): void {
    if (!key) return
    if (key.previous === undefined) registry.authStorage.keys.removeRuntime(key.provider)
    else registry.authStorage.keys.setRuntime(key.provider, key.previous)
}
