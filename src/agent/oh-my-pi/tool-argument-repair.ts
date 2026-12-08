import type {AssistantMessage} from "@oh-my-pi/pi-ai"

/**
 * Repair tool-call arguments that arrived as the provider's
 * `{__parseError, __rawJson}` sentinel because a leaked chat-template close
 * token trailed an otherwise complete JSON object.
 *
 * DeepSeek-class models served over a text transport sometimes spell the
 * per-call close as `</｜tool▁call▁end｜>` instead of `<｜tool▁call▁end｜>`, and
 * degraded spellings substitute the leading bar with `│` or `◥` or drop the
 * `tool` word. The in-band scanner only accepts the canonical spelling, so it
 * ends the call at the next opener or section close and leaves the stray closer
 * inside the argument text (`{"path":"a.json:1-45"}</◥▁call▁end｜>`).
 *
 * Repairs happen before validation, so the call executes with the arguments
 * the model meant to send instead of failing as malformed JSON.
 */

const PARSE_ERROR = "__parseError"
const RAW_JSON = "__rawJson"

/** One or more leaked close tokens after an otherwise complete top-level JSON value. */
const TEMPLATE_TAIL = /^(?:<\/?[^\s<>]{0,40}?(?:DSML[^<>]*|[▁_ ]*calls?[▁_ ]*end)[｜|]?>\s*)+$/iu

/**
 * The parsed object when `args` is a parse-failure sentinel whose raw text is
 * complete JSON plus a leaked template token; `undefined` when there is nothing
 * safe to repair.
 */
export function repairToolArguments(args: unknown): Record<string, unknown> | undefined {
    if (!isRecord(args)) return undefined
    if (typeof args[PARSE_ERROR] !== "string" || typeof args[RAW_JSON] !== "string") return undefined
    return parseArgumentsWithTemplateTail(args[RAW_JSON])
}

/**
 * Parse `raw` as the JSON argument object, tolerating only a leaked template
 * token after the closing brace. Any other trailing text is left unparsed so a
 * truncation or provider glitch still surfaces as a normal parse failure.
 */
export function parseArgumentsWithTemplateTail(raw: string): Record<string, unknown> | undefined {
    try {
        const parsed: unknown = JSON.parse(raw)
        if (isRecord(parsed)) return parsed
    } catch {
        // Fall through: the tail may be the only reason the text does not parse.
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

/** Offset just past the first complete top-level JSON object/array, or `-1`. */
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
            // A stray closer before the value opened means it is not balanced.
            if (depth === 0) return index + 1
            if (depth < 0) return -1
        }
    }
    return -1
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** The subset of the agent loop this repair patches; structural so tests need no session. */
export type ToolArgumentRepairTarget = {
    transformAssistantMessage?: (message: AssistantMessage, signal?: AbortSignal) => Promise<void> | void
    transformAssistantMessagePreservesToolCalls?: boolean
}

/**
 * Repair provider-healed calls whose JSON arguments carry a leaked chat-template
 * close token (`{"path":"a.json"}</◥▁call▁end｜>`) before schema validation.
 *
 * `transformAssistantMessage` runs once per finalized assistant message and
 * before `prepareToolCallDispatch`, and its edits are the single source of truth
 * for history, persistence, replay and execution. Wrapping it keeps any
 * transform the SDK installed (inline macro expansion) and restores it on
 * return of the cleanup function.
 */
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
            // Repair is best-effort; a failure must never abort the turn.
        }
    }
    // The transform rewrites streamed tool calls, so speculation must not plan
    // from the unrepaired arguments.
    agent.transformAssistantMessagePreservesToolCalls = false
    return () => {
        agent.transformAssistantMessage = previousTransform
        agent.transformAssistantMessagePreservesToolCalls = previousPreservesToolCalls
    }
}
