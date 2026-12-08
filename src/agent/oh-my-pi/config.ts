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

    const candidates = registry.getAll().filter(model => {
        const kind = model.kind ?? "chat"
        return model.id.toLowerCase() === modelId.toLowerCase()
            && (kind === "chat" || kind === "tiny")
            && !model.provider.startsWith(GATEWAY_PROVIDER_PREFIX)
    })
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
        const limits = turnLimits(setting, model)
        model = {
            ...model,
            ...limits,
        }
    }

    return {model, baseUrl, apiKey}
}

export async function applyTurnConfig(
    session: AgentSession, setting: TurnConfig, credentials: TurnCredentials,
): Promise<void> {
    const registry = session.modelRegistry
    const keys = registry.authStorage.keys
    const previous = runtimeKeys.get(session)
    await restoreRuntimeKey(registry, previous)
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
        await restoreRuntimeKey(registry, runtimeKeys.get(session))
        runtimeKeys.delete(session)
        if (previous) {
            const current = keys.source(previous.provider)?.kind === "runtime"
                ? await keys.peek(previous.provider) : undefined
            if (current === undefined || current === previous.previous) {
                keys.setRuntime(previous.provider, previous.apiKey)
                runtimeKeys.set(session, previous)
            }
        }
        throw error
    }
}

function requireEndpoint(registry: ModelRegistry, model: Model): void {
    if (!model.baseUrl && !registry.getProviderBaseUrl(model.provider)) {
        throw new Error(`${model.provider}/${model.id} 没有默认接口地址，请通过 baseurl 指定端点`)
    }
}

/**
 * Apply a turn's limits without widening the catalog's. Output tokens are
 * capped by the resulting context window: a few catalog rows advertise a
 * larger output budget than their input window, which would otherwise produce
 * a model whose `maxTokens` exceeds `contextWindow`.
 */
function turnLimits(setting: TurnConfig, catalog?: Model): {contextWindow: number, maxTokens: number} {
    const contextWindow = narrowerLimit(setting.contextWindow, catalog?.contextWindow)
    return {
        contextWindow,
        maxTokens: Math.min(narrowerLimit(setting.maxTokens, catalog?.maxTokens), contextWindow),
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
    const family = modelId.split("/").pop()?.trim().toLowerCase().split(/[-._:]/)[0]
    if (!family) return ["text", "image"]
    const perRegistry = gatewayInputCache.get(registry) ?? new Map<string, ("text" | "image")[]>()
    gatewayInputCache.set(registry, perRegistry)
    const cached = perRegistry.get(family)
    if (cached) return [...cached]

    const candidates = registry.getAll().filter(model => {
        const kind = model.kind ?? "chat"
        if (kind !== "chat" && kind !== "tiny") return false
        if (model.provider.startsWith(GATEWAY_PROVIDER_PREFIX)) return false
        if (model.api === "web-search" || /(?:^|-)(?:images?|tts|stt|embeddings?)$/.test(model.api)) return false
        return (
            model.identity?.class === family
            || model.id.toLowerCase().split(/[/._:-]/).includes(family)
        )
    })
    // Weakest image-capable chat model in the family: cheapest, then smallest
    // context, then smallest output budget. Its existence is what matters here;
    // the gateway model inherits the multimodal input shape, not its limits.
    const imageBaseline = candidates
        .filter(model => model.input?.includes("image"))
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

/**
 * Catalog row for a gateway id whose caller-side name carries a routing prefix
 * (`group/deepseek-v4-pro`). omp's own reference resolver strips such prefixes;
 * gateway registration must use the same reference for modality or it will
 * over-grant image support to text-only variants.
 */
function gatewayReference(registry: ModelRegistry, modelId: string): Model | undefined {
    const lower = modelId.toLowerCase()
    const suffix = modelId.split("/").pop()?.trim().toLowerCase()
    const ids = new Set([lower])
    if (suffix && suffix !== lower) ids.add(suffix)
    const candidates = registry.getAll().filter(model => {
        const kind = model.kind ?? "chat"
        return ids.has(model.id.toLowerCase())
            && (kind === "chat" || kind === "tiny")
            && !model.provider.startsWith(GATEWAY_PROVIDER_PREFIX)
    })
    return candidates.length > 0 ? pickCatalogModel(candidates, suffix ?? modelId) : undefined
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
    // An exact catalog row is authoritative for modality; a suffix reference
    // (the part after `group/`) comes next; family inference is the last resort
    // for ids the catalog does not carry (e.g. `group/deepseek`).
    const reference = catalog ?? gatewayReference(registry, modelId)
    const input = reference ? [...reference.input] : gatewayInput(registry, modelId)
    const limits = turnLimits(setting, catalog)
    registry.registerProvider(provider, {
        api: setting.protocol,
        baseUrl,
        apiKey,
        models: [{
            id: modelId,
            name: catalog?.name ?? modelId,
            input,
            contextWindow: limits.contextWindow,
            maxTokens: limits.maxTokens,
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

async function restoreRuntimeKey(registry: ModelRegistry, key?: RuntimeKey): Promise<void> {
    if (!key) return
    const keys = registry.authStorage.keys
    // A key installed outside this turn (login, CLI, embedding host) must win
    // over restoring the key this session set earlier. Only undo our own write.
    const current = keys.source(key.provider)?.kind === "runtime"
        ? await keys.peek(key.provider) : undefined
    if (current !== key.apiKey) return
    if (key.previous === undefined) keys.removeRuntime(key.provider)
    else keys.setRuntime(key.provider, key.previous)
}
