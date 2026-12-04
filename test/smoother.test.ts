import test from 'node:test';
import assert from 'node:assert/strict';
import {createAgentEventSmoother} from "../src/buffer.ts";
import type {AgentEventDelivery} from "../src/event.ts";

const envelope = {sessionId: "session", runId: "run", timestamp: 0}
const ended: AgentEventDelivery = {type: "run.ended", ...envelope, seq: 3, id: "run-end", payload: {status: "succeeded"}}
const textDelta: Extract<AgentEventDelivery, {type: "message.delta"}> = {
    type: "message.delta", ...envelope, seq: 1, id: "text",
    payload: {messageId: "message", partIndex: 1, kind: "text", delta: ""},
}

test("text pacing preserves a surrogate pair and ZWJ grapheme across frames", {timeout: 500}, async () => {
    const chunks: string[] = []
    const firstWrite = Promise.withResolvers<void>()
    const smoother = createAgentEventSmoother(event => {
        if (event.type !== "message.delta") return
        chunks.push(event.payload.delta)
        firstWrite.resolve()
    }, {intervalMs: 1, targetLagMs: 0})
    smoother.push({...textDelta, payload: {...textDelta.payload, delta: "你\uD83D"}})
    await firstWrite.promise
    assert.deepEqual(chunks, ["你"])
    smoother.push({...textDelta, payload: {...textDelta.payload, delta: "\uDE42好👨‍👩‍👧‍👦"}})
    await smoother.end()
    assert.deepEqual(chunks, ["你", "🙂好👨‍👩‍👧‍👦"])
})

test("tool results bypass queued delta chunks and completion follows the final chunk", async () => {
    const firstWrite = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const written: AgentEventDelivery[] = []
    const smoother = createAgentEventSmoother(async event => {
        written.push(event)
        if (written.length === 1) {
            firstWrite.resolve()
            await release.promise
        }
    }, {intervalMs: 10_000})
    const started: AgentEventDelivery = {type: "run.started", ...envelope, seq: 1, id: "run-start", payload: null}
    const delta: AgentEventDelivery = {
        type: "message.delta", ...envelope, seq: 1, id: "delta",
        payload: {messageId: "message", partIndex: 0, kind: "text", delta: "你好🙂世界"},
    }
    const toolResult: AgentEventDelivery = {
        type: "tool.execution.ended", ...envelope, seq: 2, id: "tool-end",
        payload: {toolCallId: "call", status: "succeeded", result: {text: "complete result"}},
    }
    smoother.push(started)
    await firstWrite.promise
    try {
        smoother.push(delta)
        smoother.push(toolResult)
        smoother.push(ended)
        assert.equal(written.length, 1)
    } finally {
        release.resolve()
    }
    await smoother.end()
    const fragments = written.filter(event => event.type === "message.delta")
    assert.deepEqual(fragments.map(event => event.payload.delta), ["你好🙂世界"])
    assert.match(fragments[0]!.id, /^[0-9a-z]+$/)
    assert.deepEqual(written[1], toolResult)
    assert.deepEqual(written.map(event => event.seq), [1, 2, 3, 4])
    assert.notEqual(fragments[0]?.id, delta.id)
    assert.deepEqual(written.at(-1), {...ended, seq: 4})
    assert.equal(delta.payload.delta, "你好🙂世界")
})

test("live listeners receive thinking deltas and message completion with usage", async () => {
    const written: AgentEventDelivery[] = []
    const smoother = createAgentEventSmoother(event => { written.push(event) }, {intervalMs: 1})
    const delta: AgentEventDelivery = {
        type: "message.delta", ...envelope, seq: 1, id: "first",
        payload: {messageId: "message", partIndex: 0, kind: "thinking_summary", delta: "abc"},
    }
    const finalMessage: AgentEventDelivery = {
        type: "message.ended", ...envelope, seq: 2, id: "final", turnId: "turn",
        payload: {
            messageId: "message", role: "assistant",
            content: [
                {kind: "thinking_summary", partIndex: 0, text: "abcd"},
                {kind: "text", partIndex: 1, text: "你好世界"},
            ],
            usage: {input: 15, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 20,
                cost: {input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003}},
        },
    }
    smoother.push(delta)
    smoother.push(finalMessage)
    smoother.push(ended)
    await smoother.end()

    assert.deepEqual(written.filter(event => event.type === "message.delta").map(event => [event.payload.kind, event.payload.delta]), [
        ["thinking_summary", "abc"],
    ])
    assert.deepEqual(written.at(-2), finalMessage)
    assert.deepEqual(written.at(-1), {...ended, seq: 3})
})

test("a burst of text is smoothly paced across multiple frames with bounded lag", {timeout: 1_000}, async () => {
    const written: string[] = []
    const drained = Promise.withResolvers<void>()
    const text = "项目说明👨‍👩‍👧‍👦".repeat(60)
    let totalLen = 0
    const smoother = createAgentEventSmoother(event => {
        if (event.type !== "message.delta") return
        written.push(event.payload.delta)
        totalLen += event.payload.delta.length
        if (totalLen === text.length) drained.resolve()
    }, {intervalMs: 5, targetLagMs: 30})
    const start = performance.now()
    smoother.push({...textDelta, payload: {...textDelta.payload, delta: text}})
    await drained.promise
    const elapsedMs = performance.now() - start
    await smoother.end()

    assert.ok(written.length > 1, `Expected burst to be split smoothly, got ${written.length} chunk(s)`)
    assert.equal(written.join(""), text)
    assert.ok(elapsedMs < 350, `Expected bounded catch-up time, took ${elapsedMs}ms`)
    for (const chunk of written) {
        assert.equal(chunk.includes("\uFFFD"), false)
        const last = chunk.charCodeAt(chunk.length - 1)
        assert.equal(last >= 0xD800 && last <= 0xDBFF, false)
    }
})

test("switching from thinking to text and cancelling immediately flush remaining thinking without lingering timers", {timeout: 500}, async () => {
    const written: AgentEventDelivery[] = []
    const firstWrite = Promise.withResolvers<void>()
    const cancelled = Promise.withResolvers<void>()
    const smoother = createAgentEventSmoother(event => {
        written.push(event)
        firstWrite.resolve()
        if (event.type === "run.ended") cancelled.resolve()
    }, {intervalMs: 10_000, targetLagMs: 50_000, thinkingTargetLagMs: 50_000})
    const thinking = "分析项目配置。".repeat(600)
    const text = "项目使用 Bun。".repeat(40)
    const terminal: AgentEventDelivery = {...ended, payload: {status: "cancelled"}}
    smoother.push({...textDelta, payload: {...textDelta.payload, partIndex: 0, kind: "thinking_summary", delta: thinking}})
    smoother.push({...textDelta, id: "body", seq: 2, payload: {...textDelta.payload, delta: text}})
    try {
        await firstWrite.promise
        assert.equal(written.length, 1)
        smoother.push(terminal)
        await cancelled.promise
        assert.deepEqual(written.filter(event => event.type === "message.delta").map(event => event.payload.delta), [thinking, text])
        assert.deepEqual(written.at(-1), terminal)
    } finally {
        await smoother.end()
    }
})

test("tool.call.ready flushes preceding text deltas to preserve causal order", {timeout: 500}, async () => {
    const written: AgentEventDelivery[] = []
    const smoother = createAgentEventSmoother(event => { written.push(event) }, {intervalMs: 10_000})
    const intro: AgentEventDelivery = {
        ...textDelta,
        payload: {...textDelta.payload, partIndex: 0, delta: "我先读取配置文件"},
    }
    const callReady: AgentEventDelivery = {
        type: "tool.call.ready", ...envelope, seq: 2, id: "call-ready",
        payload: {toolCallId: "call-1", messageId: "message", toolName: "read", args: {path: "package.json"}},
    }
    smoother.push(intro)
    smoother.push(callReady)
    await smoother.end()

    assert.deepEqual(written.map(event => event.type), ["message.delta", "tool.call.ready"])
    assert.equal(written[0]?.type === "message.delta" ? written[0].payload.delta : "", "我先读取配置文件")
})

test("tool.execution.updated coalesces to the latest snapshot per toolCallId and drops stale updates before ended", {timeout: 500}, async () => {
    const firstWrite = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const written: AgentEventDelivery[] = []
    const smoother = createAgentEventSmoother(async event => {
        written.push(event)
        if (written.length === 1) {
            firstWrite.resolve()
            await release.promise
        }
    }, {intervalMs: 10})

    const started: AgentEventDelivery = {type: "run.started", ...envelope, seq: 1, id: "run-start", payload: null}
    smoother.push(started)
    await firstWrite.promise

    try {
        // call-a receives 3 updates while write() is blocked -> coalesces to v3 only
        smoother.push({type: "tool.execution.updated", ...envelope, seq: 2, id: "u1", payload: {toolCallId: "call-a", snapshot: "v1"}})
        smoother.push({type: "tool.execution.updated", ...envelope, seq: 3, id: "u2", payload: {toolCallId: "call-a", snapshot: "v2"}})
        smoother.push({type: "tool.execution.updated", ...envelope, seq: 4, id: "u3", payload: {toolCallId: "call-a", snapshot: "v3"}})
        // call-b receives an update then ends while still queued -> stale update dropped
        smoother.push({type: "tool.execution.updated", ...envelope, seq: 5, id: "b1", payload: {toolCallId: "call-b", snapshot: "partial"}})
        smoother.push({type: "tool.execution.ended", ...envelope, seq: 6, id: "b-end", payload: {toolCallId: "call-b", status: "succeeded", result: "done"}})
    } finally {
        release.resolve()
    }
    await smoother.end()

    assert.deepEqual(
        written.map(event => event.type === "tool.execution.updated"
            ? [event.type, event.payload.toolCallId, event.payload.snapshot]
            : event.type === "tool.execution.ended"
                ? [event.type, event.payload.toolCallId, event.payload.result]
                : [event.type]),
        [
            ["run.started"],
            ["tool.execution.updated", "call-a", "v3"],
            ["tool.execution.ended", "call-b", "done"],
        ],
    )
})

test("backpressure merges incoming deltas while write is in flight instead of piling up frames", {timeout: 1_000}, async () => {
    const firstWrite = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const deltas: string[] = []
    const smoother = createAgentEventSmoother(async event => {
        if (event.type !== "message.delta") return
        deltas.push(event.payload.delta)
        if (deltas.length === 1) {
            firstWrite.resolve()
            await release.promise
        }
    }, {intervalMs: 5, targetLagMs: 0})

    smoother.push({...textDelta, payload: {...textDelta.payload, delta: "A"}})
    await firstWrite.promise

    try {
        for (const piece of ["B", "C", "D", "E", "F"]) {
            smoother.push({...textDelta, payload: {...textDelta.payload, delta: piece}})
        }
    } finally {
        release.resolve()
    }
    await smoother.end()

    assert.deepEqual(deltas, ["A", "BCDEF"])
})

test("dispose drops queued unsent chunks and cancels pending timers immediately", {timeout: 500}, async () => {
    const firstWrite = Promise.withResolvers<void>()
    const written: AgentEventDelivery[] = []
    const smoother = createAgentEventSmoother(event => {
        written.push(event)
        firstWrite.resolve()
    }, {intervalMs: 10_000, targetLagMs: 50_000})

    smoother.push({...textDelta, payload: {...textDelta.payload, delta: "第一段未发完的内容".repeat(20)}})
    await firstWrite.promise
    assert.equal(written.length, 1)

    await smoother.dispose()
    assert.equal(written.length, 1)
})
