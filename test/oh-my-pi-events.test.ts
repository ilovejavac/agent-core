import assert from "node:assert/strict"
import test from "node:test"
import type {AssistantMessage} from "@oh-my-pi/pi-ai"
import {SessionManager} from "@oh-my-pi/pi-coding-agent/session/session-manager"
import {toEvents} from "../src/agent/oh-my-pi/events.ts"
import {captureCompaction} from "../src/agent/oh-my-pi/history.ts"
import {AgentSdk} from "../src/index.ts"

test("Pi message completions expose usage for assistant messages", () => {
    const {convert} = toEvents("session")
    convert({type: "agent_start"})
    const [user] = convert({type: "message_end", message: {role: "user", content: "Hello", timestamp: 1}})
    const message: AssistantMessage = {
        role: "assistant", content: [{type: "text", text: "Hi"}], timestamp: 2,
        api: "openai-responses", provider: "openai", model: "gpt-5", stopReason: "stop",
        usage: {
            input: 10, output: 5, cacheRead: 20, cacheWrite: 0, totalTokens: 35, contextTokens: 35,
            cost: {input: 0.001, output: 0.002, cacheRead: 0.001, cacheWrite: 0, total: 0.004},
        },
    }
    const [assistant] = convert({type: "message_end", message})

    assert.ok(user?.type === "message.ended")
    assert.ok(assistant?.type === "message.ended")
    assert.equal(user.payload.role, "user")
    assert.equal(assistant.payload.role, "assistant")
    assert.equal("sdk" in user, false)
    assert.equal("sdk" in assistant, false)
    assert.equal("usage" in user.payload, false)
    assert.deepEqual(assistant.payload.usage, message.usage)
})

test("Pi events use worker IDs for events and their generated correlations", () => {
    const {convert} = toEvents("session")
    const [run] = convert({type: "agent_start"})
    const [turn] = convert({type: "turn_start"})
    const message = {role: "user", content: "Hello", timestamp: 1} as const
    const [started] = convert({type: "message_start", message})
    const [ended] = convert({type: "message_end", message})
    const [turnEnded] = convert({type: "turn_end", message, toolResults: []})
    const [compaction] = convert({type: "manual_compaction_start", mode: "summary"})

    assert.ok(run?.type === "run.started")
    assert.ok(turn?.type === "turn.started")
    assert.ok(turnEnded?.type === "turn.ended")
    assert.ok(started?.type === "message.started")
    assert.ok(ended?.type === "message.ended")
    assert.ok(compaction?.type === "context.compaction.started")
    assert.equal("sdk" in run, false)
    assert.equal("sdk" in turn, false)
    assert.equal("sdk" in turnEnded, false)
    assert.equal("sdk" in compaction, false)
    const ids = [run.id, turn.id, started.id, ended.id, compaction.id,
        run.runId, turn.payload.turnId, started.payload.messageId, compaction.payload.compactionId]
    for (const id of ids) assert.match(id, /^[0-9a-z]+$/)
    assert.equal(new Set(ids).size, ids.length)
    assert.equal(ended.runId, run.runId)
    assert.equal(ended.turnId, turn.payload.turnId)
    assert.equal(ended.payload.messageId, started.payload.messageId)
})

test("Pi pause and resume keep the same run ID, and disposal closes an open run once", () => {
    const {convert, dispose} = toEvents("session")
    const [started] = convert({type: "agent_start"})
    const [paused] = convert({type: "agent_pause", yielded: true, awaiting: true, messages: []})
    const [resumed] = convert({type: "agent_start"})
    const [ended] = dispose()

    assert.ok(started?.type === "run.started")
    assert.ok(paused?.type === "run.paused")
    assert.ok(resumed?.type === "run.resumed")
    assert.ok(ended?.type === "run.ended")
    assert.deepEqual(paused.payload, {yielded: true, awaiting: true})
    assert.equal(ended.payload.status, "cancelled")
    assert.deepEqual([paused.runId, resumed.runId, ended.runId], Array(3).fill(started.runId))
    assert.deepEqual([started.seq, paused.seq, resumed.seq, ended.seq], [1, 2, 3, 4])
    assert.deepEqual(dispose(), [])
    assert.deepEqual(convert({type: "agent_end", messages: []}), [])
})

test("Pi retry events share the enclosing run and preserve the attempt outcome", () => {
    const {convert, dispose} = toEvents("session")
    const [started] = convert({type: "agent_start"})
    const [retry] = convert({
        type: "auto_retry_start", attempt: 2, maxAttempts: 3, delayMs: 500, errorMessage: "busy",
    })
    const [result] = convert({type: "auto_retry_end", attempt: 2, success: false, finalError: "unavailable"})
    const [ended] = convert({type: "agent_end", messages: []})

    assert.ok(retry?.type === "retry.started")
    assert.ok(result?.type === "retry.ended")
    assert.equal(retry.runId, started?.runId)
    assert.equal(result.runId, started?.runId)
    assert.deepEqual(retry.payload, {attempt: 2, maxAttempts: 3, delayMs: 500, error: {message: "busy"}})
    assert.deepEqual(result.payload, {attempt: 2, success: false, error: {message: "unavailable"}})
    assert.equal(ended?.type, "run.ended")
    assert.deepEqual(ended.payload, {status: "failed", error: {message: "unavailable"}})
    assert.deepEqual(dispose(), [])
})

test("Pi failed tool executions populate payload.error alongside result", () => {
    const {convert} = toEvents("session")
    convert({type: "agent_start"})
    convert({type: "turn_start"})
    const [ended] = convert({
        type: "tool_execution_end",
        toolCallId: "call-1",
        toolName: "bash",
        isError: true,
        result: {content: [{type: "text", text: "exit code 1"}]},
    })
    assert.ok(ended?.type === "tool.execution.ended")
    assert.equal(ended.payload.status, "failed")
    assert.deepEqual(ended.payload.error, {message: "exit code 1"})
    assert.deepEqual(ended.payload.result, {content: [{type: "text", text: "exit code 1"}]})
})

test("Pi compaction retains its original scope and correlates manual and automatic results", () => {
    const sessionManager = SessionManager.inMemory()
    const firstKeptEntryId = sessionManager.appendMessage({role: "user", content: "Retained", timestamp: 1})
    const result = {summary: "summary", firstKeptEntryId, tokensBefore: 25251}
    sessionManager.appendCompaction(result.summary, undefined, firstKeptEntryId, result.tokensBefore, {tokensAfter: 7000})
    const usage = {
        input: 7000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 7000, contextTokens: 7000,
        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
    }
    const {convert} = toEvents("session", () => captureCompaction(sessionManager))
    const [manualStart] = convert({type: "manual_compaction_start", mode: "summary"})
    const [run] = convert({type: "agent_start"})
    const [autoStart] = convert({type: "auto_compaction_start", reason: "overflow", action: "context-full"})
    const [manualEnd, skippedResult] = convert({type: "manual_compaction_end", aborted: false, skipped: true})
    const [autoEnd, autoResult] = convert({
        type: "auto_compaction_end", action: "context-full", aborted: false, willRetry: true, result,
    })

    assert.ok(manualStart?.type === "context.compaction.started")
    assert.ok(manualEnd?.type === "context.compaction.ended")
    assert.ok(autoStart?.type === "context.compaction.started")
    assert.ok(autoEnd?.type === "context.compaction.ended")
    assert.equal(manualEnd.runId, undefined)
    assert.equal(manualEnd.payload.compactionId, manualStart.payload.compactionId)
    assert.equal(manualEnd.payload.status, "skipped")
    assert.equal("entries" in manualEnd.payload, false)
    assert.equal("usage" in manualEnd.payload, false)
    assert.equal(skippedResult, undefined)
    assert.ok(autoResult?.type === "context.compaction.result")
    assert.equal(autoResult.payload.sdk, AgentSdk.OhMyPi)
    assert.equal("sdk" in autoResult, false)
    assert.equal(autoEnd.runId, run?.runId)
    assert.equal(autoEnd.payload.compactionId, autoStart.payload.compactionId)
    assert.equal(autoEnd.payload.status, "succeeded")
    assert.equal(autoEnd.payload.tokensBefore, result.tokensBefore)
    assert.equal(autoEnd.payload.willRetry, true)
    assert.equal("sdk" in autoEnd, false)
    assert.equal("entries" in autoEnd.payload, false)
    assert.deepEqual(autoEnd.payload.usage, usage)
    assert.equal(autoResult.payload.compactionId, autoStart.payload.compactionId)
    assert.equal(autoResult.runId, run?.runId)
    assert.equal(autoResult.payload.summary, result.summary)
    assert.equal(autoResult.payload.tokensBefore, result.tokensBefore)
    assert.deepEqual(autoResult.payload.entries, JSON.parse(JSON.stringify(sessionManager.getBranch())))

    convert({type: "agent_end", messages: []})
    const [idleStart] = convert({type: "manual_compaction_start", mode: "summary"})
    const [idleEnd, idleResult] = convert({type: "manual_compaction_end", aborted: false, result})
    assert.ok(idleStart?.type === "context.compaction.started")
    assert.ok(idleEnd?.type === "context.compaction.ended")
    assert.equal(idleEnd.runId, undefined)
    assert.equal(idleEnd.payload.compactionId, idleStart.payload.compactionId)
    assert.equal(idleEnd.payload.status, "succeeded")
    assert.deepEqual(idleEnd.payload.usage, usage)
    assert.ok(idleResult?.type === "context.compaction.result")
    assert.equal(idleResult.runId, undefined)
    assert.equal(idleResult.payload.sdk, AgentSdk.OhMyPi)
    assert.equal(idleResult.payload.compactionId, idleStart.payload.compactionId)
    assert.deepEqual(idleResult.payload.entries, autoResult.payload.entries)
})

test("Pi checkpoints a successful shake without a summary", () => {
    const sessionManager = SessionManager.inMemory()
    sessionManager.appendMessage({role: "user", content: "Context before reset", timestamp: 1})
    sessionManager.appendResetBoundary()
    const retained = sessionManager.appendMessage({role: "user", content: "Shaken context", timestamp: 2})
    const {convert} = toEvents("session", rewriteOnly => captureCompaction(sessionManager, rewriteOnly))
    const [started] = convert({type: "auto_compaction_start", reason: "idle", action: "shake"})
    const [ended, result] = convert({
        type: "auto_compaction_end", action: "shake", result: undefined, aborted: false, willRetry: false,
    })

    assert.ok(started?.type === "context.compaction.started")
    assert.ok(ended?.type === "context.compaction.ended")
    assert.equal(ended.payload.compactionId, started.payload.compactionId)
    assert.ok(result?.type === "context.compaction.result")
    assert.equal(result.payload.compactionId, started.payload.compactionId)
    assert.equal(result.payload.summary, undefined)
    assert.deepEqual(result.payload.entries, JSON.parse(JSON.stringify([{
        ...sessionManager.getEntry(retained), parentId: null,
    }])))
    assert.equal(ended.payload.status, "succeeded")
    assert.equal("usage" in ended.payload, false)
})

test("Pi emits compaction results only after success", () => {
    let captures = 0
    const {convert} = toEvents("session", () => {
        captures++
        return undefined
    })
    for (const outcome of [
        {aborted: true},
        {aborted: false, skipped: true},
        {aborted: false, errorMessage: "Summarization failed"},
    ]) {
        convert({type: "manual_compaction_start"})
        const events = convert({type: "manual_compaction_end", ...outcome})
        assert.equal(events.length, 1)
        assert.equal(events[0]?.type, "context.compaction.ended")
    }
    assert.equal(captures, 0)

    convert({type: "manual_compaction_start"})
    const [ended, result] = convert({type: "manual_compaction_end", aborted: false,
        result: {summary: "Summary without a checkpoint", firstKeptEntryId: "entry", tokensBefore: 500}})
    assert.ok(ended?.type === "context.compaction.ended")
    assert.ok(result?.type === "context.compaction.result")
    assert.equal("usage" in ended.payload, false)
    assert.equal(result.payload.summary, "Summary without a checkpoint")
    assert.equal(result.payload.entries, undefined)
    assert.equal(result.payload.compactionId, ended.payload.compactionId)
    assert.ok(result.seq > ended.seq)
    assert.equal(captures, 1)
})
