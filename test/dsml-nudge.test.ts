import assert from "node:assert/strict"
import test from "node:test"
import type {AgentContext, AgentMessage} from "@oh-my-pi/pi-agent-core"
import {StreamMarkupHealing} from "@oh-my-pi/pi-ai/utils/stream-markup-healing"
import {SessionManager} from "@oh-my-pi/pi-coding-agent/session/session-manager"
import {withDeepseekStreamHealing} from "../src/agent/oh-my-pi/config.ts"
import {
    installDsmlNudgeNeutralizer,
    isDsmlLeakNudge,
    neutralDsmlNudge,
    rewriteDsmlLeakNudges,
} from "../src/agent/oh-my-pi/dsml-nudge.ts"
import {restoreHistory} from "../src/agent/oh-my-pi/history.ts"
import type {AgentEvent, AgentEventData} from "../src/event.ts"

/** The prompt omp injects after an unhealed DeepSeek tool-call leak. */
const NUDGE = "Tool call failed: your previous response tried to invoke a tool, but the tool-call markup "
    + "was malformed, so it arrived as plain text, no tool was executed, and the broken markup was removed.\n\n"
    + "```\n<｜DSML｜tool_calls>\n<｜DSML｜invoke name=\"read\">\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>\n```\n"

test("rewrites the DSML nudge in string and part-shaped developer messages", () => {
    const message = (role: "developer" | "user", content: unknown): AgentMessage =>
        ({role, content, timestamp: 1}) as AgentMessage
    const contentOf = (index: number): unknown => (rewritten[index] as {content?: unknown}).content
    const messages: AgentMessage[] = [
        message("developer", NUDGE),
        message("developer", [{type: "text", text: "Be concise."}]),
        message("developer", [{type: "text", text: NUDGE}]),
        message("user", NUDGE),
    ]
    const rewritten = rewriteDsmlLeakNudges(messages)
    assert.equal(rewritten.length, messages.length)
    assert.equal(contentOf(0), neutralDsmlNudge())
    assert.deepEqual(contentOf(1), [{type: "text", text: "Be concise."}])
    assert.deepEqual(contentOf(2), [{type: "text", text: neutralDsmlNudge()}])
    // Prose from the user that happens to quote the nudge is conversation, not a nudge.
    assert.equal(contentOf(3), NUDGE)
    assert.equal(rewritten[3], messages[3])
})

test("leaves the ordinary conversation untouched and reuses the same array", () => {
    const messages: AgentMessage[] = [
        {role: "user", content: "hi", timestamp: 1},
        {role: "assistant", content: [{type: "text", text: "hello"}], timestamp: 2},
    ] as AgentMessage[]
    assert.equal(rewriteDsmlLeakNudges(messages), messages)
})

test("recognizes the nudge only when it carries both the failure line and the envelope", () => {
    assert.equal(isDsmlLeakNudge(NUDGE), true)
    assert.equal(isDsmlLeakNudge("Tool call failed: your previous response tried to invoke a tool."), false)
    assert.equal(isDsmlLeakNudge("<｜DSML｜tool_calls>"), false)
})

test("the installed hook neutralizes the nudge before every provider call and restores on cleanup", () => {
    type Hook = (signal: AbortSignal | undefined, context: AgentContext) => void
    const hooks: Hook[] = []
    const agent = {
        addBeforeModelCallHook(hook: Hook) {
            hooks.push(hook)
            return () => {
                const index = hooks.indexOf(hook)
                if (index !== -1) hooks.splice(index, 1)
            }
        },
    }
    const cleanup = installDsmlNudgeNeutralizer(agent)
    assert.equal(hooks.length, 1)

    const context = {messages: [{role: "developer", content: NUDGE, timestamp: 1}]} as unknown as AgentContext
    hooks[0]?.(undefined, context)
    assert.equal((context.messages[0] as {content?: unknown}).content, neutralDsmlNudge())

    cleanup()
    assert.equal(hooks.length, 0)
})

test("restored history carries the neutral retry instead of the envelope example", () => {
    const history: AgentEvent[] = []
    const append = (data: AgentEventData) => {
        history.push({...data, id: String(history.length + 1), sessionId: "session", seq: history.length + 1, timestamp: 1})
    }
    append({type: "message.ended", runId: "run", payload: {messageId: "user", role: "user", content: [
        {partIndex: 0, kind: "text", text: "read the file"},
    ]}})
    append({type: "message.ended", runId: "run", payload: {messageId: "nudge", role: "system", content: [
        {partIndex: 0, kind: "text", text: NUDGE},
    ]}})

    const sessionManager = SessionManager.inMemory()
    restoreHistory(sessionManager, history)
    const messages = sessionManager.buildSessionContext().messages
    const nudge = messages.find(message => message.role === "developer")
    assert.ok(nudge)
    const text = typeof nudge.content === "string"
        ? nudge.content
        : nudge.content.map(part => part.type === "text" ? part.text : "").join("")
    assert.equal(text, neutralDsmlNudge())
    assert.equal(text.includes("<｜DSML｜"), false)
})

test("gateway-registered DeepSeek models get the DSML stream healer", () => {
    const base = {
        provider: "agent-gateway-openai-responses", id: "deepseek-flash", name: "deepseek-flash",
        api: "openai-responses", baseUrl: "http://127.0.0.1:4455/v1",
        input: ["text"], contextWindow: 128_000, maxTokens: 8_192,
        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
        compat: {supportsDeveloperRole: true, streamMarkupHealingPattern: undefined},
        identity: {class: "deepseek"},
    }
    const healed = withDeepseekStreamHealing(base as never)
    assert.equal((healed.compat as {streamMarkupHealingPattern?: string}).streamMarkupHealingPattern, "dsml")
    // Existing compat axes survive the override, and a second pass is a no-op.
    assert.equal((healed.compat as {supportsDeveloperRole?: boolean}).supportsDeveloperRole, true)
    assert.equal(withDeepseekStreamHealing(healed), healed)

    const other = {...base, id: "gpt-5", name: "gpt-5", identity: {class: "openai"}}
    assert.equal(withDeepseekStreamHealing(other as never), other)
})

test("the declared dialect heals leaked envelopes whose close token is misspelled", () => {
    const model = withDeepseekStreamHealing({
        provider: "agent-gateway-openai-responses", id: "deepseek-flash", name: "deepseek-flash",
        api: "openai-responses", compat: {}, identity: {class: "deepseek"},
    } as never)
    const pattern = (model.compat as {streamMarkupHealingPattern?: "dsml"}).streamMarkupHealingPattern
    assert.equal(pattern, "dsml")

    const envelope = (close: string) => "<｜DSML｜tool_calls>\n<｜DSML｜invoke name=\"read\">\n"
        + "<｜DSML｜parameter name=\"path\" string=\"true\">E:/agent/a.json:1-45</｜DSML｜parameter>\n"
        + `</｜DSML｜invoke>\n${close}`
    // Every spelling observed in the field: U+2502 for the bar, U+25E5 for the
    // bar and token name, and a close that lost the `tool` word.
    type ToolCallEvent = {type: "toolCall", call: {name: string, arguments: string}}
    type HealingEvent = ToolCallEvent | {type: string, text?: string}
    const create = StreamMarkupHealing as unknown as new (options: {pattern: string}) => {
        feedEvents(text: string): HealingEvent[]
        flushEvents(): HealingEvent[]
    }
    for (const close of ["</｜DSML｜tool_calls>", "<│tool▁call▁end｜>", "<◥tool▁call▁end｜>", "<│▁call▁end｜>"]) {
        const healer = new create({pattern: pattern!})
        const events: HealingEvent[] = [...healer.feedEvents(envelope(close)), ...healer.flushEvents()]
        const calls = events.filter((event): event is ToolCallEvent => event.type === "toolCall")
        assert.equal(calls.length, 1, close)
        assert.equal(calls[0]!.call.name, "read")
        assert.equal(calls[0]!.call.arguments, '{"path":"E:/agent/a.json:1-45"}')
        const text = events.filter((event): event is {type: "text", text: string} => event.type === "text")
        assert.equal(text.map(event => event.text).join(""), "")
    }
})
