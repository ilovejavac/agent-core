import assert from "node:assert/strict"
import test from "node:test"
import type {AssistantMessage} from "@oh-my-pi/pi-ai"
import {SessionManager} from "@oh-my-pi/pi-coding-agent/session/session-manager"
import {restoreHistory} from "../src/agent/oh-my-pi/history.ts"
import {
    installToolArgumentRepair,
    parseArgumentsWithTemplateTail,
    repairToolArguments,
    type ToolArgumentRepairTarget,
} from "../src/agent/oh-my-pi/tool-argument-repair.ts"
import type {AgentEvent, AgentEventData} from "../src/event.ts"

const parseError = "Unexpected trailing characters at position 59"

test("repairs a call whose JSON is followed by the triangle-glyph close token", () => {
    const raw = `{"path":"E:/agent/build/analysis/S01_cam_bgonly.json:1-45"}</◥▁call▁end｜>`
    assert.deepEqual(repairToolArguments({__parseError: parseError, __rawJson: raw}), {
        path: "E:/agent/build/analysis/S01_cam_bgonly.json:1-45",
    })
})

test("repairs the box-drawing spelling and a missing tool word", () => {
    assert.deepEqual(
        repairToolArguments({__parseError: parseError, __rawJson: `{"command":"ls -la"}</│tool▁call▁end｜>`}),
        {command: "ls -la"},
    )
    assert.deepEqual(
        repairToolArguments({__parseError: parseError, __rawJson: `{"command":"ls -la"}</◥▁call▁end｜>`}),
        {command: "ls -la"},
    )
})

test("repairs the canonical close token and stacked close tokens", () => {
    assert.deepEqual(
        parseArgumentsWithTemplateTail(`{"path":"notes.md"}<｜tool▁call▁end｜>`),
        {path: "notes.md"},
    )
    assert.deepEqual(
        parseArgumentsWithTemplateTail(`{"path":"notes.md"}</│tool▁call▁end｜><｜tool▁calls▁end｜>\n`),
        {path: "notes.md"},
    )
    assert.deepEqual(
        parseArgumentsWithTemplateTail(`{"path":"notes.md"}</｜DSML｜invoke>`),
        {path: "notes.md"},
    )
})

test("keeps braces and escapes inside strings while finding the tail", () => {
    const raw = `{"content":"a } {\\"x\\":1} \\\\ b"}</◥▁call▁end｜>`
    assert.deepEqual(parseArgumentsWithTemplateTail(raw), {content: `a } {"x":1} \\ b`})
})

test("leaves unrelated trailing text, truncation and non-tail failures alone", () => {
    assert.equal(parseArgumentsWithTemplateTail(`{"path":"notes.md"} trailing prose`), undefined)
    assert.equal(parseArgumentsWithTemplateTail(`{"path":"notes.md"}… [truncated 40 chars]`), undefined)
    assert.equal(parseArgumentsWithTemplateTail(`{"path":`), undefined)
    assert.equal(parseArgumentsWithTemplateTail(`[1,2]</◥▁call▁end｜>`), undefined)
    assert.equal(parseArgumentsWithTemplateTail(`not json at all`), undefined)
})

test("only touches parse-failure sentinels", () => {
    assert.equal(repairToolArguments({path: "notes.md"}), undefined)
    assert.equal(repairToolArguments({__parseError: parseError}), undefined)
    assert.equal(repairToolArguments({__rawJson: `{"path":"notes.md"}</◥▁call▁end｜>`}), undefined)
    assert.equal(repairToolArguments(null), undefined)
    assert.equal(repairToolArguments("text"), undefined)
})

test("still accepts already valid JSON", () => {
    assert.deepEqual(parseArgumentsWithTemplateTail(`{"path":"notes.md"}`), {path: "notes.md"})
    assert.deepEqual(parseArgumentsWithTemplateTail(`  {"path":"notes.md"}  `), {path: "notes.md"})
})

test("restored history replaces the sentinel with the repaired arguments", () => {
    const history: AgentEvent[] = []
    const append = (data: AgentEventData, turnId?: string) => {
        history.push({
            ...data,
            id: String(history.length + 1),
            sessionId: "session",
            seq: history.length + 1,
            turnId,
            timestamp: 1,
        })
    }
    append({type: "tool.call.ready", runId: "run", payload: {
        toolCallId: "call-read",
        messageId: "assistant",
        toolName: "read",
        args: {
            __parseError: parseError,
            __rawJson: `{"path":"E:/agent/build/analysis/S01_cam_bgonly.json:1-45"}</◥▁call▁end｜>`,
        },
    }}, "turn")
    append({type: "message.ended", runId: "run", payload: {
        messageId: "assistant",
        role: "assistant",
        content: [{partIndex: 0, kind: "tool_call", toolCallId: "call-read"}],
    }}, "turn")

    const sessionManager = SessionManager.inMemory()
    restoreHistory(sessionManager, history)
    const messages = sessionManager.getEntries().flatMap(entry => entry.type === "message" ? [entry.message] : [])
    const call = messages
        .flatMap(message => message.role === "assistant" ? message.content : [])
        .find(part => part.type === "toolCall")
    assert.deepEqual(call?.arguments, {path: "E:/agent/build/analysis/S01_cam_bgonly.json:1-45"})
})

function assistantMessage(arguments_: Record<string, unknown>): AssistantMessage {
    return {
        role: "assistant",
        content: [
            {type: "text", text: "Reading the analysis."},
            {type: "toolCall", id: "call-read", name: "read", arguments: arguments_},
        ],
        api: "openai-responses",
        provider: "gateway",
        model: "group/deepseek",
        stopReason: "toolUse",
        timestamp: 1,
        usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
        },
    }
}

test("the installed transform repairs a finalized message before dispatch", async () => {
    const agent: ToolArgumentRepairTarget = {}
    const uninstall = installToolArgumentRepair(agent)
    try {
        assert.equal(agent.transformAssistantMessagePreservesToolCalls, false)
        const message = assistantMessage({
            __parseError: parseError,
            __rawJson: `{"path":"E:/agent/build/analysis/full_cam.json:1-45"}</│tool▁call▁end｜>`,
        })
        await agent.transformAssistantMessage!(message, undefined)
        const call = message.content.find(part => part.type === "toolCall")
        assert.deepEqual(call?.type === "toolCall" ? call.arguments : undefined, {
            path: "E:/agent/build/analysis/full_cam.json:1-45",
        })
    } finally {
        uninstall()
    }
})

test("the install keeps the SDK transform and cleanup restores both fields", async () => {
    const seen: AssistantMessage[] = []
    const previous = (message: AssistantMessage) => {
        seen.push(message)
    }
    const agent: ToolArgumentRepairTarget = {
        transformAssistantMessage: previous,
        transformAssistantMessagePreservesToolCalls: true,
    }
    const uninstall = installToolArgumentRepair(agent)
    const message = assistantMessage({path: "notes.md"})
    await agent.transformAssistantMessage!(message, undefined)
    assert.deepEqual(seen, [message])
    assert.deepEqual(message.content[1], {
        type: "toolCall", id: "call-read", name: "read", arguments: {path: "notes.md"},
    })
    uninstall()
    assert.equal(agent.transformAssistantMessage, previous)
    assert.equal(agent.transformAssistantMessagePreservesToolCalls, true)
})
