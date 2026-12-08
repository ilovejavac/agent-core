import type {AgentContext, AgentMessage} from "@oh-my-pi/pi-agent-core"

/**
 * omp injects `prompts/dsml-tool-call-leak.md` when a finalized assistant turn
 * carried DeepSeek tool-call markup that could not be healed (agent-loop,
 * `MAX_DSML_LEAK_NUDGES`). The prompt does not only say "that call failed": it
 * spells out a complete `<｜DSML｜tool_calls>` envelope as the format to use.
 *
 * That example is the problem. On hosts that do return native function calls
 * (verified against the local gateway), a model that sees the envelope in its
 * own history copies it and starts writing tool calls as text; the text then
 * misspells the close token (`</◥▁call▁end｜>`), which no scanner accepts, so the
 * call is stripped, the nudge is injected again, and every later turn repeats
 * the cycle. The nudge also persists in session history, so a single bad turn
 * poisons every restored conversation.
 *
 * Rewriting the nudge to a dialect-neutral retry keeps omp's recovery intent
 * (tell the model its call failed, ask it to retry) while removing both the
 * example and the leftover copy in restored history.
 */

const NUDGE_MARKER = "your previous response tried to invoke a tool"
const NUDGE_ENVELOPE = "<｜DSML｜tool_calls>"

/** Dialect-neutral replacement for the envelope-spelling nudge. */
export function neutralDsmlNudge(): string {
    return "Your previous tool call was malformed and no tool ran. "
        + "Re-issue it through the native tool-calling interface, with the arguments as structured JSON. "
        + "Do not write tool-call markup, tags or special tokens as text."
}

/** Whether `text` is omp's DeepSeek tool-call leak nudge, in any of its spellings. */
export function isDsmlLeakNudge(text: string): boolean {
    return text.includes(NUDGE_MARKER) && text.includes(NUDGE_ENVELOPE)
}

function rewriteMessage(message: AgentMessage): AgentMessage | undefined {
    if (message.role !== "developer") return undefined
    const {content} = message
    if (typeof content === "string") {
        return isDsmlLeakNudge(content) ? {...message, content: neutralDsmlNudge()} : undefined
    }
    let changed = false
    const parts = content.map(part => {
        if (part.type !== "text" || !isDsmlLeakNudge(part.text)) return part
        changed = true
        return {...part, text: neutralDsmlNudge()}
    })
    return changed ? {...message, content: parts} : undefined
}

/**
 * Replace every DSML leak nudge in `messages` with a dialect-neutral retry
 * instruction; the same array when nothing changed. Markup inside ordinary
 * conversation and tool output is left alone.
 */
export function rewriteDsmlLeakNudges(messages: AgentMessage[]): AgentMessage[] {
    let out: AgentMessage[] | undefined
    for (let index = 0; index < messages.length; index++) {
        const message = messages[index]!
        const rewritten = rewriteMessage(message)
        if (rewritten === undefined) {
            out?.push(message)
            continue
        }
        out ??= messages.slice(0, index)
        out.push(rewritten)
    }
    return out ?? messages
}

/**
 * Rewrite the nudge before every provider call. omp appends it after the turn
 * it wants to recover, so the request that carries it is the one that would
 * teach the model the envelope; the stored history is cleaned at restore time.
 */
export function installDsmlNudgeNeutralizer(agent: {
    addBeforeModelCallHook(hook: (signal: AbortSignal | undefined, context: AgentContext) => void): () => void
}): () => void {
    return agent.addBeforeModelCallHook((_signal, context) => {
        context.messages = rewriteDsmlLeakNudges(context.messages)
    })
}
