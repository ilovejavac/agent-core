import {
    AuthStorage,
    completeSimple,
    type ApiKey,
    type AssistantMessage,
    type AuthCredentialStore,
} from "@oh-my-pi/pi-ai"
import {ModelRegistry} from "@oh-my-pi/pi-coding-agent/config/model-registry"
import {discoverSessionAuthStorage} from "@oh-my-pi/pi-coding-agent/session/auth-broker-config"
import type {AgentOptions, TitleResult, TurnCredentials} from "../../model.ts"
import {extractTitleInput, MAX_TITLE_INPUT_CHARS} from "../../session-manager/types.ts"
import {resolveTurnModel} from "./config.ts"
import {createOhMyPiSettings} from "./settings.ts"
import {thinkingLevels} from "./thinking.ts"

export {extractTitleInput, MAX_TITLE_INPUT_CHARS}
export const DEFAULT_TITLE_TIMEOUT_MS = 30_000

export const DEFAULT_TITLE_PROMPT = [
    "根据用户的消息生成一个简短、准确的对话标题。",
    "要求：",
    "1. 使用与用户消息相同的语言（中文通常 5-15 个字，英文通常 3-8 个词）。",
    "2. 只输出单行纯文本标题本身，不要包含引号、书名号、Markdown 标记、前缀（如“标题：”）或句末标点。",
].join("\n")

const THINKING_BLOCK_RE = /<(think|thinking|reasoning)\b[^>]*>[\s\S]*?<\/\1>/gi
const UNCLOSED_THINKING_RE = /<(think|thinking|reasoning)\b[^>]*>[\s\S]*$/i
const TITLE_TAG_RE = /<title\b[^>]*>([\s\S]*?)<\/title>/i
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]+/g
const LEADING_HEADING_RE = /^#+\s*/
const LEADING_LABEL_RE = /^(?:对话标题|会话标题|标题|title)\s*[:：-]\s*/i

const QUOTE_PAIRS: readonly [string, string][] = [
    ['"', '"'],
    ["'", "'"],
    ["`", "`"],
    ["“", "”"],
    ["‘", "’"],
    ["《", "》"],
    ["「", "」"],
    ["『", "』"],
]

export type GenerateTitleDeps = {
    complete?: typeof completeSimple
    timeoutMs?: number
    registry?: ModelRegistry
}

const currentTimeMs = (): number => typeof Temporal !== "undefined"
    ? Temporal.Now.instant().epochMilliseconds
    : Date.now()

export function toTitleError(error: unknown, fallbackMessage = "标题生成失败"): Error {
    if (error instanceof Error) return error
    const text = typeof error === "string" ? error.trim() : String(error ?? "").trim()
    return new Error(text || fallbackMessage)
}

export function sanitizeGeneratedTitle(raw: string): string | undefined {
    let cleaned = raw
        .replace(THINKING_BLOCK_RE, "")
        .replace(UNCLOSED_THINKING_RE, "")
        .trim()
    if (!cleaned) return undefined

    const tagged = TITLE_TAG_RE.exec(cleaned)
    if (tagged?.[1] !== undefined) {
        cleaned = tagged[1].trim()
    }

    const firstLine = cleaned
        .split(/\r?\n/)
        .map(line => line.replace(CONTROL_CHARS_RE, " ").trim())
        .find(line => line.length > 0)
    if (!firstLine) return undefined

    let title = firstLine
        .replace(LEADING_HEADING_RE, "")
        .replace(LEADING_LABEL_RE, "")
        .trim()

    let unwrapped = true
    while (unwrapped && title.length > 0) {
        unwrapped = false
        for (const [open, close] of QUOTE_PAIRS) {
            if (title.startsWith(open) && title.endsWith(close) && title.length > open.length + close.length) {
                const inner = title.slice(open.length, title.length - close.length).trim()
                if (inner.length > 0 && !inner.includes(open) && !inner.includes(close)) {
                    title = inner
                    unwrapped = true
                    break
                }
            }
        }
    }

    title = title.replace(/\s+/g, " ").trim()
    return title.length > 0 ? title : undefined
}

function extractAssistantText(message: AssistantMessage): string {
    const chunks: string[] = []
    for (const part of message.content) {
        if (part.type === "text") {
            chunks.push(part.text)
        }
    }
    return chunks.join("")
}

function createEphemeralCredentialStore(): AuthCredentialStore {
    return {
        close() {},
        listAuthCredentials: () => [],
        updateAuthCredential() {},
        deleteAuthCredential: async () => false,
        tryDisableAuthCredentialIfMatches: () => false,
        replaceAuthCredentials: async () => [],
        upsertAuthCredential: async () => [],
        deleteAuthCredentials: async () => {},
        getCache: () => null,
        setCache() {},
        cleanExpiredCache() {},
    }
}

async function openIsolatedRegistry(
    options: AgentOptions,
    credentials: TurnCredentials,
): Promise<{registry: ModelRegistry; dispose: () => void}> {
    const settings = createOhMyPiSettings()
    const hasExplicitKey = Boolean(credentials.apiKey?.trim())
    if (hasExplicitKey) {
        const authStorage = new AuthStorage(createEphemeralCredentialStore())
        const registry = new ModelRegistry(authStorage, undefined, {
            ignoreLocalModelConfig: true,
            settings,
        })
        return {
            registry,
            dispose: () => authStorage.close(),
        }
    }

    const authStorage = await discoverSessionAuthStorage(undefined, {
        settings,
        cwd: options.cwd,
    })
    try {
        const registry = new ModelRegistry(authStorage, undefined, {settings})
        return {
            registry,
            dispose: () => authStorage.close(),
        }
    } catch (error) {
        authStorage.close()
        throw error
    }
}

export async function generateOhMyPiTitle(
    input: string,
    options: AgentOptions,
    credentials: TurnCredentials,
    customTitlePrompt?: string,
    deps?: GenerateTitleDeps,
): Promise<TitleResult> {
    const trimmedInput = input.trim()
    if (!trimmedInput) {
        return {error: new Error("标题生成输入不能为空")}
    }

    const timeoutMs = deps?.timeoutMs ?? DEFAULT_TITLE_TIMEOUT_MS
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
            controller.abort(new Error(`标题生成超时（${timeoutMs}ms）`))
        }, timeoutMs)
    }

    let disposeRegistry: (() => void) | undefined
    try {
        let registry = deps?.registry
        if (!registry) {
            const opened = await openIsolatedRegistry(options, credentials)
            registry = opened.registry
            disposeRegistry = opened.dispose
        }

        const {model: resolvedModel, apiKey} = resolveTurnModel(registry, options.setting, credentials)
        const model = resolvedModel.thinking && (resolvedModel.thinking.unverified || resolvedModel.thinking.dialectUnverified)
            ? {
                ...resolvedModel,
                thinking: {
                    ...resolvedModel.thinking,
                    unverified: false,
                    dialectUnverified: false,
                },
            }
            : resolvedModel

        let requestApiKey: ApiKey
        if (apiKey) {
            requestApiKey = apiKey
        } else {
            const resolvedKey = await registry.getApiKey(model, undefined, {signal: controller.signal})
            if (!resolvedKey) {
                throw new Error(`${model.provider}/${model.id} 缺少有效的 API Key`)
            }
            requestApiKey = registry.resolver(model)
        }

        if (controller.signal.aborted) {
            throw toTitleError(controller.signal.reason, "标题生成已取消")
        }

        const systemPrompt = customTitlePrompt?.trim() || DEFAULT_TITLE_PROMPT
        const complete = deps?.complete ?? completeSimple
        const response = await complete(
            model,
            {
                systemPrompt: [systemPrompt],
                messages: [{
                    role: "user",
                    content: `<user_message>\n${trimmedInput}\n</user_message>`,
                    timestamp: currentTimeMs(),
                }],
            },
            {
                apiKey: requestApiKey,
                reasoning: thinkingLevels.low,
                hideThinkingSummary: true,
                signal: controller.signal,
            },
        )

        if (controller.signal.aborted || response.stopReason === "aborted") {
            throw toTitleError(controller.signal.reason, response.errorMessage || "标题生成已取消")
        }
        if (response.stopReason === "error") {
            throw new Error(response.errorMessage || "标题生成请求失败")
        }

        const title = sanitizeGeneratedTitle(extractAssistantText(response))
        if (!title) {
            throw new Error("模型未返回有效标题")
        }
        return {title}
    } catch (error) {
        return {error: toTitleError(error)}
    } finally {
        if (timer !== undefined) clearTimeout(timer)
        disposeRegistry?.()
    }
}
