import assert from "node:assert/strict"
import test from "node:test"
import {createAssistantMessageEventStream, type AssistantMessage, type UserMessage} from "@oh-my-pi/pi-ai"
import {createAgentSession} from "@oh-my-pi/pi-coding-agent/sdk"
import {SessionManager} from "@oh-my-pi/pi-coding-agent/session/session-manager"
import {applyTurnConfig} from "../src/agent/oh-my-pi/config.ts"
import {captureCompaction, restoreHistory} from "../src/agent/oh-my-pi/history.ts"
import {AgentSdk, type AgentEvent, type AgentEventData} from "../src/event.ts"

test("a fresh Pi session resumes from stored messages and paired tool results", async () => {
    const history: AgentEvent[] = []
    const append = (data: AgentEventData, turnId?: string, seq = history.length + 1) => {
        history.push({...data, id: String(history.length + 1), sessionId: "session", seq, turnId, timestamp: 1})
    }
    const runId = "first-run"
    append({type: "message.ended", runId, payload: {messageId: "user", role: "user", content: [
        {partIndex: 0, kind: "text", text: "Compare the results."},
    ]}})
    for (const toolCallId of ["call-first", "call-second", "call-missing"]) {
        append({type: "tool.call.ready", runId, payload: {
            toolCallId, messageId: "assistant", toolName: "read", args: {path: toolCallId},
        }}, "turn")
    }
    append({type: "message.ended", runId, payload: {messageId: "assistant", role: "assistant", content: [
        {partIndex: 2, kind: "tool_call", toolCallId: "call-second"},
        {partIndex: 0, kind: "thinking_summary", text: "Check each result."},
        {partIndex: 1, kind: "tool_call", toolCallId: "call-first"},
        {partIndex: 3, kind: "tool_call", toolCallId: "call-missing"},
    ]}}, "turn")
    append({type: "tool.execution.ended", runId, payload: {
        toolCallId: "call-second", status: "failed", error: {message: "Not found"},
    }}, "turn")
    append({type: "tool.execution.ended", runId, payload: {
        toolCallId: "call-first", status: "succeeded", result: {content: [{type: "text", text: "First result"}]},
    }}, "turn")
    append({type: "message.ended", runId: "next-run", payload: {messageId: "answer", role: "assistant", content: [
        {partIndex: 0, kind: "text", text: "I found one result."},
    ]}}, "next-turn", 1)

    const sessionManager = SessionManager.inMemory()
    restoreHistory(sessionManager, history)
    const {session} = await createAgentSession({cwd: process.cwd(), sessionManager})
    try {
        await applyTurnConfig(session, {
            revision: 1, protocol: "openai-responses", model: "gpt-5",
            contextWindow: 200_000, maxTokens: 32_000, thinkingLevel: "none",
        }, {apiKey: "sk-test"})
        const {messages} = session.agent.state
        const restored = messages.filter(message => message.role === "user" || message.role === "assistant" || message.role === "toolResult")
        assert.deepEqual(restored.map(message => message.role), ["user", "assistant", "toolResult", "toolResult", "toolResult", "assistant"])
        assert.deepEqual(restored[1]?.content, [
            {type: "thinking", thinking: "Check each result.", summary: true},
            ...["call-first", "call-second", "call-missing"].map(id => ({
                type: "toolCall", id, name: "read", arguments: {path: id},
            })),
        ])
        const toolResults = restored.filter(message => message.role === "toolResult")
        assert.deepEqual(toolResults.map(result => [result.toolCallId, result.isError, result.content]), [
            ["call-first", false, [{type: "text", text: "First result"}]],
            ["call-second", true, [{type: "text", text: "Not found"}]],
            ["call-missing", true, [{type: "text", text: "No result was recorded for this tool call."}]],
        ])

        let userContent: UserMessage["content"] | undefined
        session.agent.streamFn = (model, context) => {
            userContent = context.messages.find(message => message.role === "user")?.content
            const message: AssistantMessage = {
                role: "assistant", content: [{type: "text", text: "Continued."}],
                api: model.api, provider: model.provider, model: model.id, stopReason: "stop",
                timestamp: Temporal.Now.instant().epochMilliseconds,
                usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
                    cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
            }
            const stream = createAssistantMessageEventStream()
            stream.push({type: "start", partial: message})
            stream.push({type: "done", reason: "stop", message})
            stream.end()
            return stream
        }
        await session.resume()
        await session.waitForIdle()
        const userText = typeof userContent === "string" ? userContent : userContent?.flatMap(part =>
            part.type === "text" ? [part.text] : []).join("\n")
        assert.match(userText ?? "", /Compare the results\./)
    } finally {
        await session.dispose()
    }
})

test("restores the latest compaction and subsequent messages from a JSON round trip", () => {
    const source = SessionManager.inMemory()
    const appendUser = (content: string) => source.appendMessage({role: "user", content, timestamp: 1})
    appendUser("Discarded prefix")
    const firstTail = appendUser("Discarded by later compaction")
    source.appendCompaction("Older summary", undefined, firstTail, 200)
    const older = captureCompaction(source)
    assert.ok(older)

    const retainedId = appendUser("Retained request")
    const assistant: AssistantMessage = {
        role: "assistant", content: [{type: "toolCall", id: "call", name: "read", arguments: {path: "notes.md"}}],
        api: "openai-responses", provider: "openai", model: "gpt-5", stopReason: "toolUse", timestamp: 2,
        usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
    }
    source.appendMessage(assistant)
    source.appendCompaction("Latest summary", "Latest", retainedId, 300, {method: "soft"})
    const latest = captureCompaction(source)
    assert.ok(latest)
    assert.deepEqual(latest.map(entry => entry.type), ["message", "message", "compaction"])
    assert.equal(latest[0]?.parentId, null)
    assert.doesNotMatch(JSON.stringify(latest), /Discarded|Older summary/)

    const toolResult = {content: [{type: "text" as const, text: "Read result"}]}
    const history: AgentEvent[] = []
    const append = (data: AgentEventData, seq: number) => {
        history.push({...data, id: String(history.length + 1), sessionId: "session", timestamp: 3, seq})
    }
    append({type: "message.ended", runId: "old-run", payload: {messageId: "old", role: "user", content: [
        {partIndex: 0, kind: "text", text: "Discarded prefix"},
    ]}}, 1)
    append({type: "context.compaction.result", payload: {
        compactionId: "old", trigger: "manual", sdk: AgentSdk.OhMyPi, entries: JSON.parse(JSON.stringify(older)),
    }}, 9)
    append({type: "context.compaction.result", payload: {
        compactionId: "latest", trigger: "automatic", sdk: AgentSdk.OhMyPi, entries: JSON.parse(JSON.stringify(latest)),
    }}, 1)
    append({type: "tool.execution.ended", runId: "run", payload: {toolCallId: "call", status: "succeeded", result: toolResult}}, 2)
    append({type: "message.ended", runId: "run", payload: {messageId: "post", role: "user", content: [
        {partIndex: 0, kind: "text", text: "Post-compaction question"},
    ]}}, 3)
    append({type: "context.compaction.ended", payload: {compactionId: "failed", trigger: "manual", status: "failed"}}, 4)

    const restored = SessionManager.inMemory()
    restoreHistory(restored, JSON.parse(JSON.stringify(history)))
    assert.equal(restored.getBranch().length, 5)
    const messages = restored.buildSessionContext().messages
    assert.deepEqual(messages.map(message => message.role), ["compactionSummary", "user", "assistant", "toolResult", "user"])
    const [summary, retained, call, result, post] = messages
    assert.ok(summary?.role === "compactionSummary")
    assert.equal(summary.summary, "Latest summary")
    assert.equal(summary.shortSummary, "Latest")
    assert.equal(summary.tokensBefore, 300)
    assert.equal(summary.method, "soft")
    assert.ok(retained?.role === "user")
    assert.equal(retained.content, "Retained request")
    assert.deepEqual(call, assistant)
    assert.ok(result?.role === "toolResult")
    assert.equal(result.toolCallId, "call")
    assert.deepEqual(result.content, toolResult.content)
    assert.ok(post?.role === "user")
    assert.deepEqual(post.content, [{type: "text", text: "Post-compaction question"}])

    const legacy = SessionManager.inMemory()
    const legacyHistory = history.map(event => event.type === "context.compaction.result" && event.payload.entries
        ? {...event, type: "context.compaction.ended", payload: {...event.payload, sdk: undefined, status: "succeeded"}}
        : event)
    restoreHistory(legacy, JSON.parse(JSON.stringify(legacyHistory)))
    assert.deepEqual(legacy.buildSessionContext().messages, messages)

    const foreignSnapshot = JSON.parse(JSON.stringify({
        type: "context.compaction.result", id: "foreign", sessionId: "session", timestamp: 4, seq: 5,
        payload: {compactionId: "foreign", trigger: "automatic", sdk: "codex", entries: older},
    })) as AgentEvent
    const mixed = SessionManager.inMemory()
    const legacyTaggedSnapshot = {
        ...foreignSnapshot, sdk: "codex",
        payload: {compactionId: "legacy-foreign", trigger: "automatic", entries: older},
    }
    restoreHistory(mixed, JSON.parse(JSON.stringify([...history, foreignSnapshot, legacyTaggedSnapshot])))
    assert.deepEqual(mixed.buildSessionContext().messages, messages)

    const fallback = SessionManager.inMemory()
    const userEvents = history.filter(event => event.type === "message.ended" && event.payload.role === "user")
    restoreHistory(fallback, [...userEvents, foreignSnapshot])
    assert.deepEqual(fallback.buildSessionContext().messages, [
        {role: "user", content: [{type: "text", text: "Discarded prefix"}], timestamp: 3},
        {role: "user", content: [{type: "text", text: "Post-compaction question"}], timestamp: 3},
    ])
})
