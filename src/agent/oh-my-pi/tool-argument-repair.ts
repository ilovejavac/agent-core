import type {AssistantMessage} from "@oh-my-pi/pi-ai"

/**
 * Repair tool-call arguments that arrived as `{__parseError, __rawJson}` solely
 * because a leaked DeepSeek / chat-template close token trailed an otherwise
 * complete top-level JSON argument object (e.g. `{"path":"a.ts"}</◥▁call▁end｜>`).
 */

const PARSE_ERROR = "__parseError"
const RAW_JSON = "__rawJson"

const TEMPLATE_TAIL = /^(?:<\/?[^\s<>]{0,40}?(?:DSML[^<>]*|[▁_ ]*calls?[▁_ ]*end)[｜|]?>\s*)+$/iu

export function repairToolArguments(args: unknown): Record<string, unknown> | undefined {
    if (!isRecord(args)) return undefined
    if (typeof args[PARSE_ERROR] !== "string" || typeof args[RAW_JSON] !== "string") return undefined
    return parseArgumentsWithTemplateTail(args[RAW_JSON])
}

export function parseArgumentsWithTemplateTail(raw: string): Record<string, unknown> | undefined {
    try {
        const parsed: unknown = JSON.parse(raw)
        if (isRecord(parsed)) return parsed
    } catch {
        // Fall through: check whether only a trailing leaked template token broke JSON.parse.
    }
    const end = endOfTopLevelJson(raw)
    if (end === -1 || !TEMPLATE_TAIL.test(raw.slice(end))) return undefined
    try {
        const parsed: unknown = JSON.parse(raw.slice(0, end))
        return isRecord(parsed) ? parsed : undefined
    } catch {
        return undefined
    }
}

function endOfTopLevelJson(text: string): number {
    let start = 0
    while (start < text.length && /\s/.test(text[start]!)) start++
    const first = text[start]
    if (first !== "{" && first !== "[") return -1
    let depth = 0
    let inString = false
    let escaped = false
    for (let index = start; index < text.length; index++) {
        const char = text[index]!
        if (inString) {
            if (escaped) escaped = false
            else if (char === "\\") escaped = true
            else if (char === '"') inString = false
            continue
        }
        if (char === '"') inString = true
        else if (char === "{" || char === "[") depth++
        else if (char === "}" || char === "]") {
            depth--
            if (depth === 0) return index + 1
            if (depth < 0) return -1
        }
    }
    return -1
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value)
}

export type ToolArgumentRepairTarget = {
    transformAssistantMessage?: (message: AssistantMessage, signal?: AbortSignal) => Promise<void> | void
    transformAssistantMessagePreservesToolCalls?: boolean
}

export function installToolArgumentRepair(agent: ToolArgumentRepairTarget): () => void {
    const previousTransform = agent.transformAssistantMessage
    const previousPreservesToolCalls = agent.transformAssistantMessagePreservesToolCalls
    agent.transformAssistantMessage = async (message, signal) => {
        await previousTransform?.(message, signal)
        try {
            for (const block of message.content) {
                if (block.type !== "toolCall") continue
                const repaired = repairToolArguments(block.arguments)
                if (repaired !== undefined) block.arguments = repaired
            }
        } catch {
            // Best-effort repair; never abort a turn.
        }
    }
    agent.transformAssistantMessagePreservesToolCalls = false
    return () => {
        agent.transformAssistantMessage = previousTransform
        agent.transformAssistantMessagePreservesToolCalls = previousPreservesToolCalls
    }
}
