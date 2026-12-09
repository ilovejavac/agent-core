import type {AgentContext, AgentMessage} from "@oh-my-pi/pi-agent-core"

/**
 * Even when native tool calling is active (`supportsTools: true` and
 * `tools.format: "native"`), omp's `agent-loop` enables DSML leak recovery for
 * DeepSeek-classified models. If an upstream DeepSeek response spontaneously
 * leaks broken DSML text that the stream healer could not convert into a tool
 * call, omp strips the text and injects `prompts/dsml-tool-call-leak.md` — a
 * developer prompt containing a full `<｜DSML｜tool_calls>` example instructing
 * the model to "Re-issue the intended call now in this shape".
 *
 * On native tool-calling gateways (`openai-responses` / `openai-completions`),
 * showing that raw DSML envelope teaches the model to stop calling structured
 * native tools and keep emitting DSML text in a self-reinforcing loop. We
 * rewrite that developer nudge into a dialect-neutral native tool retry prompt.
 */

const NUDGE_MARKER = "your previous response tried to invoke a tool"
const NUDGE_ENVELOPE = "<｜DSML｜tool_calls>"

export function neutralDsmlNudge(): string {
    return "Your previous tool call was malformed and no tool ran. "
        + "Re-issue it through the native tool-calling interface with structured JSON arguments. "
        + "Do not write tool-call markup, DSML tags, or chat-template special tokens as plain text."
}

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

export function installDsmlNudgeNeutralizer(agent: {
    addBeforeModelCallHook(hook: (signal: AbortSignal | undefined, context: AgentContext) => void): () => void
}): () => void {
    return agent.addBeforeModelCallHook((_signal, context) => {
        context.messages = rewriteDsmlLeakNudges(context.messages)
    })
}
