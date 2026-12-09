import assert from "node:assert/strict"
import test from "node:test"
import {createAgentSession, resolveDialect} from "@oh-my-pi/pi-coding-agent/sdk"
import {SessionManager} from "@oh-my-pi/pi-coding-agent/session/session-manager"
import {createAssistantMessageEventStream, type AssistantMessage} from "@oh-my-pi/pi-ai"
import {applyTurnConfig} from "../src/agent/oh-my-pi/config.ts"
import {installDsmlNudgeNeutralizer, isDsmlLeakNudge} from "../src/agent/oh-my-pi/dsml-nudge.ts"
import {toEvents} from "../src/agent/oh-my-pi/events.ts"
import {restoreHistory} from "../src/agent/oh-my-pi/history.ts"
import {createOhMyPiSettings} from "../src/agent/oh-my-pi/settings.ts"
import {installToolArgumentRepair, repairToolArguments} from "../src/agent/oh-my-pi/tool-argument-repair.ts"
import type {AgentEvent} from "../src/event.ts"

test("createOhMyPiSettings locks tools.format to native even when a model has supportsTools: false", async () => {
    const {session} = await createAgentSession({
        cwd: process.cwd(),
        settings: createOhMyPiSettings(),
        sessionManager: SessionManager.inMemory(),
    })
    try {
        session.modelRegistry.registerProvider("test-no-tools", {
            api: "openai-responses",
            baseUrl: "https://gateway.invalid/v1",
            apiKey: "sk-test",
            models: [{
                id: "group/deepseek",
                name: "group/deepseek",
                input: ["text"],
                supportsTools: false,
                contextWindow: 128_000,
                maxTokens: 16_384,
                cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
            }],
        })
        const model = session.modelRegistry.find("test-no-tools", "group/deepseek")!
        assert.equal(model.supportsTools, false)
        await session.setModelTemporary(model)

        const seen = Promise.withResolvers<{toolNames: string[], prompt: string}>()
        session.agent.streamFn = (_m, context) => {
            seen.resolve({
                toolNames: context.tools?.map(tool => tool.name) ?? [],
                prompt: JSON.stringify(context.systemPrompt ?? []),
            })
            const stream = createAssistantMessageEventStream()
            const message: AssistantMessage = {
                role: "assistant",
                content: [{type: "text", text: "ok"}],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: {
                    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
                    cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
                },
                stopReason: "stop",
                timestamp: Date.now(),
            }
            stream.push({type: "start", partial: message})
            queueMicrotask(() => {
                stream.push({type: "done", reason: "stop", message})
                stream.end()
            })
            return stream
        }

        await session.agent.prompt("hi")
        const {toolNames, prompt} = await seen.promise
        assert.ok(toolNames.includes("read"), `expected native tools even with supportsTools=false, got ${toolNames.join(",")}`)
        assert.equal(prompt.includes("DSML"), false)
    } finally {
        await session.dispose()
    }
})

test("spontaneous malformed DSML leak on openai-responses retries without teaching <｜DSML｜tool_calls> or polluting history", async () => {
    const settings = createOhMyPiSettings()
    const {session} = await createAgentSession({
        cwd: process.cwd(),
        settings,
        sessionManager: SessionManager.inMemory(),
    })
    const unsubscribeNudge = installDsmlNudgeNeutralizer(session.agent)
    const eventsConverter = toEvents("sess-dsml")
    const emitted: AgentEvent[] = []
    const unsubscribeEvents = session.subscribe(event => emitted.push(...eventsConverter.convert(event)))

    try {
        await applyTurnConfig(session, {
            revision: 1,
            protocol: "openai-responses",
            baseurl: "https://gateway.invalid/v1",
            model: "group/deepseek",
            contextWindow: 200_000,
            maxTokens: 32_000,
            thinkingLevel: "high",
        }, {apiKey: "sk-test"})

        let calls = 0
        const seenMessages: string[] = []
        session.agent.streamFn = (model, context) => {
            calls++
            seenMessages.push(JSON.stringify(context.messages))
            const stream = createAssistantMessageEventStream()
            const text = calls === 1
                ? 'Reading file...\n<｜DSML｜invoke name="read">\n<｜DSML｜parameter name="path" string="true">package.json</｜DSML｜parameter>\n</｜DSML｜invoke>'
                : "Recovered cleanly."
            const message: AssistantMessage = {
                role: "assistant",
                content: [{type: "text", text}],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: {
                    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
                    cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
                },
                stopReason: "stop",
                timestamp: Date.now(),
            }
            stream.push({type: "start", partial: message})
            queueMicrotask(() => {
                stream.push({type: "done", reason: "stop", message})
                stream.end()
            })
            return stream
        }

        await session.agent.prompt("read package.json")
        assert.equal(calls, 2)
        assert.equal(seenMessages[1]!.includes("<｜DSML｜tool_calls>"), false)
        assert.equal(seenMessages[1]!.includes("native tool-calling interface"), true)

        const emittedText = JSON.stringify(emitted)
        assert.equal(emittedText.includes("<｜DSML｜tool_calls>"), false)
    } finally {
        unsubscribeEvents()
        unsubscribeNudge()
        await session.dispose()
    }
})

test("restoreHistory sanitizes legacy persisted DSML leak nudges and repairs trailing template tokens in tool args", () => {
    const legacyNudge =
        "Tool call failed: your previous response tried to invoke a tool, but the tool-call markup was malformed.\n" +
        "<｜DSML｜tool_calls>\n<｜DSML｜invoke name=\"TOOL_NAME\">\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>"
    assert.equal(isDsmlLeakNudge(legacyNudge), true)

    const history: AgentEvent[] = [
        {
            id: "1",
            sessionId: "s1",
            seq: 1,
            timestamp: 1000,
            runId: "r1",
            turnId: "t1",
            type: "message.ended",
            payload: {
                messageId: "m-sys",
                role: "system",
                content: [{partIndex: 0, kind: "text", text: legacyNudge}],
            },
        },
        {
            id: "2",
            sessionId: "s1",
            seq: 2,
            timestamp: 1001,
            runId: "r1",
            turnId: "t2",
            type: "tool.call.ready",
            payload: {
                toolCallId: "tc-1",
                messageId: "m-asst",
                toolName: "read",
                args: {
                    __parseError: "Unexpected non-whitespace character after JSON",
                    __rawJson: '{"path":"README.md"}</◥▁call▁end｜>',
                },
            },
        },
        {
            id: "3",
            sessionId: "s1",
            seq: 3,
            timestamp: 1002,
            runId: "r1",
            turnId: "t2",
            type: "message.ended",
            payload: {
                messageId: "m-asst",
                role: "assistant",
                content: [{partIndex: 0, kind: "tool_call", toolCallId: "tc-1"}],
            },
        },
    ]

    const manager = SessionManager.inMemory()
    restoreHistory(manager, history)
    const serialized = JSON.stringify(manager.getBranch())
    assert.equal(serialized.includes("<｜DSML｜tool_calls>"), false)
    assert.equal(serialized.includes("native tool-calling interface"), true)
    assert.equal(serialized.includes('"path":"README.md"'), true)
    assert.equal(serialized.includes("__parseError"), false)
})

test("tool-argument-repair strips trailing leaked template tokens and preserves genuine JSON errors", async () => {
    assert.deepEqual(
        repairToolArguments({
            __parseError: "Unexpected token <",
            __rawJson: '{"path":"src/index.ts"}</◥▁call▁end｜>',
        }),
        {path: "src/index.ts"},
    )
    assert.deepEqual(
        repairToolArguments({
            __parseError: "Unexpected token <",
            __rawJson: '{"cmd":"ls"}</｜DSML｜parameter>',
        }),
        {cmd: "ls"},
    )
    assert.equal(
        repairToolArguments({
            __parseError: "Unexpected end of JSON input",
            __rawJson: '{"path":"unterminated',
        }),
        undefined,
    )

    const target: Parameters<typeof installToolArgumentRepair>[0] = {}
    const uninstall = installToolArgumentRepair(target)
    const msg = {
        role: "assistant",
        content: [{
            type: "toolCall",
            id: "c1",
            name: "read",
            arguments: {
                __parseError: "Unexpected token <",
                __rawJson: '{"path":"package.json"}</｜tool▁call▁end｜>',
            },
        }],
    } as unknown as AssistantMessage
    await target.transformAssistantMessage!(msg)
    assert.deepEqual((msg.content[0] as {arguments: unknown}).arguments, {path: "package.json"})
    uninstall()
})
