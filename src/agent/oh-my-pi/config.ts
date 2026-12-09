import {classifyModel} from "@oh-my-pi/pi-catalog/compat/taxonomy"
import type {ModelIdentity} from "@oh-my-pi/pi-catalog/compat/types"
import type {AgentSession} from "@oh-my-pi/pi-coding-agent/session/agent-session"
import type {ModelRegistry, ProviderConfigInput} from "@oh-my-pi/pi-coding-agent/config/model-registry"
import type {Model} from "@oh-my-pi/pi-ai"
import type {TurnConfig, TurnCredentials, TurnProtocol} from "../../model.ts"
import {
    GATEWAY_PROVIDER_PREFIX,
    isChatCatalogModel,
    narrowerLimit,
    pickCatalogModel,
    pickTurnModel,
    vendorProvidersForModel,
} from "./model-selection.ts"
import {thinkingLevels} from "./thinking.ts"

type RuntimeKey = {provider: string, apiKey: string, previous?: string}
type GatewayModelDefinition = NonNullable<ProviderConfigInput["models"]>[number]

const DEFAULT_GATEWAY_CONTEXT_WINDOW = 128_000
const DEFAULT_GATEWAY_MAX_TOKENS = 16_384

const VISION_MARKER_RE = /(?:^|[/._:-])(?:vl|vision|omni|pixtral|multimodal)(?:$|[/._:-]|\d)/i
const NON_THINKING_MARKER_RE = /(?:^|[/._:-])(?:non|no)[-_]?thinking(?:$|[/._:-])/i
const MANDATORY_REASONING_MARKER_RE = /(?:^|[/._:-])(?:reasoner|r1|qwq|thinking)(?:$|[/._:-])/i
const DEEPSEEK_STREAM_HEAL_RE = /deepseek|dsml/i
const GPT_4O_RE = /(?:^|[/._:-])gpt-4o(?:$|[/._:-])/i
const GLM_Z1_RE = /(?:^|[/._:-])glm-z1(?:$|[/._:-])/i
const MOONSHOT_V1_RE = /(?:^|[/._:-])moonshot-v1(?:$|[/._:-])/i

const runtimeKeys = new WeakMap<AgentSession, RuntimeKey>()
const registeredGatewayModels = new WeakMap<ModelRegistry, Map<string, Map<string, GatewayModelDefinition>>>()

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

    if (baseUrl) {
        const model = registerGateway(registry, setting, modelId, baseUrl, apiKey!)
        requireEndpoint(registry, model)
        return {model, baseUrl, apiKey}
    }

    const matching = findProtocolCatalogModels(registry, modelId, setting.protocol, Boolean(apiKey))
    if (matching.length === 0) {
        throw new Error(`找不到与 ${setting.protocol}/${modelId} 匹配的模型`)
    }

    let model = apiKey
        ? pickCatalogModel(matching, modelId)!
        : pickTurnModel(matching, modelId, candidate => registry.hasConfiguredAuth(candidate))!

    requireEndpoint(registry, model)

    const limits = turnLimits(setting, model)
    model = {
        ...model,
        ...limits,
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

/**
 * Look up catalog chat models for non-gateway turns. When an explicit turn key
 * is supplied and the vendor class is known, query only that vendor's provider
 * slice first so standard model resolution never materializes the full ~5K
 * bundled catalog unless no vendor-owned row serves the requested protocol.
 */
function findProtocolCatalogModels(
    registry: ModelRegistry,
    modelId: string,
    protocol: TurnProtocol,
    preferVendorSlice: boolean,
): Model[] {
    const lowerId = modelId.toLowerCase()
    const matches = (model: Model): boolean =>
        model.id.toLowerCase() === lowerId && model.api === protocol && isChatCatalogModel(model)

    if (preferVendorSlice) {
        const providers = vendorProvidersForModel(modelId)
        if (providers) {
            const vendorMatches = providers.flatMap(provider => registry.getProviderModels(provider)).filter(matches)
            if (vendorMatches.length > 0) return vendorMatches
        }
    }

    return registry.getAll().filter(matches)
}

function requireEndpoint(registry: ModelRegistry, model: Model): void {
    if (!model.baseUrl && !registry.getProviderBaseUrl(model.provider)) {
        throw new Error(`${model.provider}/${model.id} 没有默认接口地址，请通过 baseurl 指定端点`)
    }
}

/**
 * Apply a turn's limits without widening an official catalog model's limits.
 * `contextWindow` and `maxTokens` (`max_output_tokens`) are independent caps;
 * omp's `fitOutputTokensToContextWindow` handles per-request prompt+output
 * fitting dynamically at send time when the endpoint shares one total window.
 */
function turnLimits(setting: TurnConfig, catalog?: Model): {contextWindow: number, maxTokens: number} {
    return {
        contextWindow: narrowerLimit(setting.contextWindow, catalog?.contextWindow),
        maxTokens: narrowerLimit(setting.maxTokens, catalog?.maxTokens),
    }
}

/**
 * Gateway limits come directly from the caller's `TurnConfig` (never clamped to
 * a same-id catalog row, since gateway ids are routing aliases).
 */
function gatewayLimits(setting: TurnConfig): {contextWindow: number, maxTokens: number} {
    return {
        contextWindow: setting.contextWindow > 0 ? setting.contextWindow : DEFAULT_GATEWAY_CONTEXT_WINDOW,
        maxTokens: setting.maxTokens > 0 ? setting.maxTokens : DEFAULT_GATEWAY_MAX_TOKENS,
    }
}

function revisionLessThan(revision: string | undefined, major: number, minor = 0): boolean {
    if (!revision) return false
    const [revMajor = 0, revMinor = 0] = revision.split(".").map(Number)
    if (!Number.isFinite(revMajor) || !Number.isFinite(revMinor)) return false
    return revMajor < major || (revMajor === major && revMinor < minor)
}

/**
 * Resolve input modalities for a gateway model in O(1) without scanning the
 * catalog: explicit `setting.input` wins, otherwise infer from the structured
 * vendor class / vision markers.
 */
export function inferGatewayInput(
    setting: Pick<TurnConfig, "input">,
    modelId: string,
    identity: ModelIdentity = classifyModel("agent-gateway", modelId, {lenient: true}),
): ("text" | "image")[] {
    if (setting.input !== undefined) {
        return setting.input.includes("image") ? ["text", "image"] : ["text"]
    }
    if (VISION_MARKER_RE.test(modelId)) return ["text", "image"]
    if (identity.class === "ai21" || identity.class === "gpt-oss") return ["text"]
    return ["text", "image"]
}

/**
 * Resolve `reasoning` for a gateway model in O(1) without falling back to omp's
 * bundled reference lookup (which maps `group/deepseek` to `web/deepseek` with
 * `reasoning: false`, and `deepseek-reasoner` to `aimlapi`'s `reasoning: false`
 * row, while leaving unknown ids `unverified` and triggering multi-call probes).
 */
export function inferGatewayReasoning(
    setting: Pick<TurnConfig, "reasoning" | "thinkingLevel">,
    modelId: string,
    identity: ModelIdentity = classifyModel("agent-gateway", modelId, {lenient: true}),
): boolean {
    if (setting.reasoning !== undefined) return setting.reasoning
    if (NON_THINKING_MARKER_RE.test(modelId)) return false

    const mandatoryReasoning = identity.thinkingVariant === true
        || identity.family === "o-series"
        || identity.family === "reasoner"
        || identity.family === "r1"
        || MANDATORY_REASONING_MARKER_RE.test(modelId)

    if (setting.thinkingLevel === "none" && !mandatoryReasoning) return false
    if (mandatoryReasoning) return true

    if (identity.class === "ai21" || MOONSHOT_V1_RE.test(modelId)) return false
    if (identity.class === "openai" && identity.family === "gpt") {
        if (GPT_4O_RE.test(modelId) || revisionLessThan(identity.revision, 5, 0)) return false
    }
    if (identity.class === "anthropic" && revisionLessThan(identity.revision, 3, 7)) return false
    if (identity.class === "gemini" && revisionLessThan(identity.revision, 2, 5)) return false
    if (identity.class === "deepseek" && identity.family === "v3" && revisionLessThan(identity.revision, 3, 1)) {
        return false
    }
    if (identity.class === "glm" && revisionLessThan(identity.revision, 4, 5) && !GLM_Z1_RE.test(modelId)) {
        return false
    }
    if (identity.class === "qwen" && revisionLessThan(identity.revision, 3, 0)) return false

    return true
}

function gatewayProviderId(protocol: TurnProtocol, baseUrl: string): string {
    const normalizedUrl = baseUrl.trim().replace(/\/+$/, "")
    let hash = 2166136261
    for (let index = 0; index < normalizedUrl.length; index++) {
        hash ^= normalizedUrl.charCodeAt(index)
        hash = Math.imul(hash, 16777619)
    }
    return `${GATEWAY_PROVIDER_PREFIX}${protocol}-${(hash >>> 0).toString(36)}`
}

function isAnthropicOAuthKey(apiKey: string): boolean {
    return apiKey.includes("sk-ant-oat")
}

function registerGateway(
    registry: ModelRegistry,
    setting: TurnConfig,
    modelId: string,
    baseUrl: string,
    apiKey: string,
): Model {
    const provider = gatewayProviderId(setting.protocol, baseUrl)
    const identity = classifyModel(provider, modelId, {lenient: true})
    const input = inferGatewayInput(setting, modelId, identity)
    const reasoning = inferGatewayReasoning(setting, modelId, identity)
    const limits = gatewayLimits(setting)
    const needsDeepseekStreamHeal =
        (setting.protocol === "openai-responses" || setting.protocol === "openai-completions")
        && (identity.class === "deepseek" || DEEPSEEK_STREAM_HEAL_RE.test(modelId))

    const definition: GatewayModelDefinition = {
        id: modelId,
        name: modelId,
        kind: "chat",
        input,
        reasoning,
        contextWindow: limits.contextWindow,
        maxTokens: limits.maxTokens,
        // Never allow id-based catalog inference (e.g. `web/deepseek`) to
        // downgrade tool support into an in-band text dialect.
        supportsTools: true,
        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
        ...(needsDeepseekStreamHeal ? {compat: {streamMarkupHealingPattern: "dsml" as const}} : {}),
    }

    let perRegistry = registeredGatewayModels.get(registry)
    if (!perRegistry) {
        perRegistry = new Map()
        registeredGatewayModels.set(registry, perRegistry)
    }
    let perProvider = perRegistry.get(provider)
    if (!perProvider) {
        perProvider = new Map()
        perRegistry.set(provider, perProvider)
    }
    perProvider.set(modelId.toLowerCase(), definition)

    registry.registerProvider(provider, {
        api: setting.protocol,
        baseUrl,
        apiKey,
        models: [...perProvider.values()],
    })

    const model = registry.find(provider, modelId)
    if (!model) throw new Error(`找不到模型：${provider}/${modelId}`)

    // omp's `resolveCustomModelIsOAuth` forces `isOAuth: true` on all custom
    // `anthropic-messages` providers when `auth` is unspecified, which rewrites
    // tool names (`_read`, `_bash`), injects Claude Code billing headers, and
    // omits `x-api-key`. Disable OAuth shaping for standard API-key gateways.
    if (setting.protocol === "anthropic-messages" && !isAnthropicOAuthKey(apiKey)) {
        for (const registered of registry.getProviderModels(provider)) {
            registered.isOAuth = false
        }
        model.isOAuth = false
    }

    return model
}

async function restoreRuntimeKey(registry: ModelRegistry, key?: RuntimeKey): Promise<void> {
    if (!key) return
    const keys = registry.authStorage.keys
    const current = keys.source(key.provider)?.kind === "runtime"
        ? await keys.peek(key.provider) : undefined
    if (current !== key.apiKey) return
    if (key.previous === undefined) keys.removeRuntime(key.provider)
    else keys.setRuntime(key.provider, key.previous)
}
