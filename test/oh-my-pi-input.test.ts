import assert from "node:assert/strict"
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join} from "node:path"
import test from "node:test"
import {createAssistantMessageEventStream, type AssistantMessage} from "@oh-my-pi/pi-ai"
import type {AgentContext} from "@oh-my-pi/pi-agent-core"
import type {AgentSession} from "@oh-my-pi/pi-coding-agent/session/agent-session"
import {SessionManager} from "@oh-my-pi/pi-coding-agent/session/session-manager"
import type {AgentEvent} from "../src/event.ts"
import type {AgentOptions, AgentSkill, UserInput} from "../src/model.ts"
import {AbstractAgent} from "../src/agent/core.ts"
import {toEvents} from "../src/agent/oh-my-pi/events.ts"
import {captureCompaction, restoreHistory} from "../src/agent/oh-my-pi/history.ts"
import {associateInput, stripInputMarkersFromContext} from "../src/agent/oh-my-pi/input-marker.ts"
import {CreateOhMyPiAgent} from "../src/agent/oh-my-pi/index.ts"
import {AgentSdk} from "../src/index.ts"

class InputCaptureAgent extends AbstractAgent {
    readonly received: {renderedText: string; originalText: string; mode: "steer" | "followup" | "aside"}[] = []

    constructor(skills: readonly AgentSkill[]) {
        super("input-test", skills)
    }

    async waitForEnd(): Promise<void> {}
    subscribe(): () => void { return () => undefined }
    protected override async sendUserInput(
        renderedText: string, originalText: string, mode: "steer" | "followup" | "aside",
    ): Promise<void> {
        this.received.push({renderedText, originalText, mode})
    }
    protected override async handleControlInput(): Promise<void> {}
    protected override async doDispose(): Promise<void> {}
}

function userInput(prompt: string, mode: UserInput["mode"]): UserInput {
    return {kind: "user-input", prompt, mode, attachments: [], mentions: []}
}

const options = {} as AgentOptions

test("agent core passes rendered text and the exact original text for matched and unmatched skills", async () => {
    const skill: AgentSkill = {
        name: "review", path: "/skills/review/SKILL.md", description: "Review code", content: "Review instructions",
    }
    const agent = new InputCaptureAgent([skill])
    const matchedPrompt = "  [$review](/skills/review/SKILL.md)\nplease review\t "
    const unmatchedPrompt = " /local-command {{template}} \n\t"

    await agent.handleInput(userInput(matchedPrompt, "steer"), options)
    await agent.handleInput(userInput(unmatchedPrompt, "followup"), options)

    assert.equal(agent.received[0]?.originalText, matchedPrompt)
    assert.match(agent.received[0]?.renderedText ?? "", /# Skills\n\n## 1\. review\n\n- Path: `\/skills\/review\/SKILL\.md`\n\nReview instructions/)
    assert.ok(agent.received[0]?.renderedText.includes(matchedPrompt))
    assert.deepEqual(agent.received[1], {
        renderedText: unmatchedPrompt, originalText: unmatchedPrompt, mode: "followup",
    })
})

test("encode52 correlations distinguish repeated text and clean only request-context copies", () => {
    const originals = new Map<string, string>()
    const first = associateInput("rendered first", "  same original\n", originals)
    const second = associateInput("rendered second", "  same original\n", originals)
    assert.notEqual(first.id, second.id)
    assert.match(first.id, /^[a-zA-Z]+$/)
    assert.equal(originals.get(first.id), "  same original\n")
    assert.equal(originals.get(second.id), "  same original\n")

    const rawUserMessage = {role: "user" as const, content: [{type: "text" as const, text: first.prompt}], timestamp: 1}
    const context: AgentContext = {systemPrompt: [], messages: [rawUserMessage]}
    stripInputMarkersFromContext(context)

    assert.deepEqual(context.messages[0]?.role === "user" ? context.messages[0].content : undefined, [
        {type: "text", text: "rendered first"},
    ])
    assert.match(rawUserMessage.content[0]?.text ?? "", /agent-core-input:/)
})

test("OMP requests bypass local prompt expansion and emit clean correlated input events", async () => {
    const skill: AgentSkill = {
        name: "review", path: "/skills/review/SKILL.md", description: "Review code", content: "Review instructions",
    }
    const matchedText = "## My request:\n  [$review](/skills/review/SKILL.md)\ncheck\t "
    const localSyntaxText = "/local-command {{template}} \n\t"
    const cwd = await mkdtemp(join(tmpdir(), "agent-core-omp-input-"))

    try {
        const promptsPath = join(cwd, ".omp", "prompts")
        await mkdir(promptsPath, {recursive: true})
        await writeFile(join(promptsPath, "local-command.md"), "---\ndescription: Must not expand\n---\nTEMPLATE EXPANDED")
        const options: AgentOptions = {
            cwd,
            setting: {
                revision: 1, protocol: "openai-responses", model: "gpt-5",
                contextWindow: 200_000, maxTokens: 32_000, thinkingLevel: "none",
            },
        }
        const agent = await CreateOhMyPiAgent("session", options, [skill], {apiKey: "sk-test"})
        const core = (agent as unknown as {core: AgentSession}).core
        const contexts: string[] = []
        core.agent.streamFn = (model, context) => {
            contexts.push(JSON.stringify(context.messages))
            const message: AssistantMessage = {
                role: "assistant", content: [{type: "text", text: "done"}],
                api: model.api, provider: model.provider, model: model.id, stopReason: "stop",
                timestamp: Date.now(), usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
                    cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
            }
            const stream = createAssistantMessageEventStream()
            stream.push({type: "start", partial: message})
            stream.push({type: "done", reason: "stop", message})
            stream.end()
            return stream
        }
        const events: AgentEvent[] = []
        agent.subscribe(event => events.push(event))

        try {
            await agent.handleInput(userInput(matchedText, "steer"), options)
            await agent.handleInput(userInput(localSyntaxText, "followup"), options)

            assert.equal(contexts.length, 2)
            assert.doesNotMatch(contexts.join("\n"), /agent-core-input:/)
            assert.match(contexts[0] ?? "", /# Skills\\n\\n## 1\. review\\n\\n- Path: `\/skills\/review\/SKILL\.md`\\n\\nReview instructions/)
            assert.match(contexts[1] ?? "", /\/local-command \{\{template\}\}/)
            assert.doesNotMatch(contexts[1] ?? "", /TEMPLATE EXPANDED/)
            const userEvents = events.flatMap(event =>
                event.type === "message.ended" && event.payload.role === "user" ? [event] : [])
            assert.equal(userEvents.length, 2)
            assert.deepEqual(userEvents.map(event =>
                event.type === "message.ended" && event.payload.role === "user" ? event.payload.originalText : undefined),
            [matchedText, localSyntaxText])
            assert.match(JSON.stringify(userEvents), /Review instructions\\n\\n---\\n\\n## My request:/)
            assert.doesNotMatch(JSON.stringify(userEvents), /# User Request/)
            assert.doesNotMatch(JSON.stringify(userEvents), /agent-core-input:/)
        } finally {
            await agent.dispose()
        }
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("user events correlate interleaved repeated prompts and omit markers for every role", () => {
    const originals = new Map<string, string>()
    const steer = associateInput("rendered steer", "same exact text  \n", originals)
    const followup = associateInput("rendered followup", "same exact text  \n", originals)
    const {convert} = toEvents("session", undefined, originals)
    convert({type: "agent_start"})

    const [followupEvent] = convert({
        type: "message_end", message: {role: "user", content: followup.prompt, timestamp: 1},
    })
    const [steerEvent] = convert({
        type: "message_end", message: {role: "user", content: steer.prompt, timestamp: 2},
    })
    const assistantMessage = {
        role: "assistant" as const, content: [{type: "text" as const, text: "done"}], timestamp: 3,
        api: "openai-responses" as const, provider: "test", model: "test", stopReason: "stop" as const,
        usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
    }
    const [assistantEvent] = convert({type: "message_end", message: assistantMessage})
    const [systemEvent] = convert({type: "message_end", message: {role: "developer", content: "system", timestamp: 4}})

    assert.ok(followupEvent?.type === "message.ended")
    assert.ok(steerEvent?.type === "message.ended")
    assert.equal(followupEvent.payload.role, "user")
    assert.equal(steerEvent.payload.role, "user")
    assert.equal(followupEvent.payload.originalText, "same exact text  \n")
    assert.equal(steerEvent.payload.originalText, "same exact text  \n")
    assert.deepEqual(followupEvent.payload.content, [{partIndex: 0, kind: "text", text: "rendered followup"}])
    assert.deepEqual(steerEvent.payload.content, [{partIndex: 0, kind: "text", text: "rendered steer"}])
    assert.ok(assistantEvent?.type === "message.ended")
    assert.equal("originalText" in assistantEvent.payload, false)
    assert.ok(systemEvent?.type === "message.ended")
    assert.equal(systemEvent.payload.role, "system")
    assert.equal("originalText" in systemEvent.payload, false)
    assert.equal(originals.size, 0)
})

test("compaction snapshots strip markers from cloned user entries and restore rendered text", () => {
    const originals = new Map<string, string>()
    const correlated = associateInput("skill-rendered context", "raw request", originals)
    const source = SessionManager.inMemory()
    const userEntryId = source.appendMessage({role: "user", content: correlated.prompt, timestamp: 1})
    source.appendCompaction("summary", undefined, userEntryId, 120)
    const snapshot = captureCompaction(source)

    assert.ok(snapshot)
    const snapshotUser = snapshot.find(entry => entry.type === "message" && entry.message.role === "user")
    assert.ok(snapshotUser?.type === "message" && snapshotUser.message.role === "user")
    assert.equal(snapshotUser.message.content, "skill-rendered context")
    assert.equal(JSON.stringify(snapshot).includes("originalText"), false)
    assert.equal(JSON.stringify(source.getBranch()).includes("agent-core-input:"), true)

    const history: AgentEvent[] = [{
        type: "context.compaction.result", id: "checkpoint", sessionId: "session", timestamp: 2, seq: 1,
        payload: {
            compactionId: "compaction", trigger: "manual", sdk: AgentSdk.OhMyPi,
            entries: JSON.parse(JSON.stringify(snapshot)),
        },
    }]
    const restored = SessionManager.inMemory()
    restoreHistory(restored, history)
    const restoredUser = restored.buildSessionContext().messages.find(message => message.role === "user")
    assert.equal(restoredUser?.role === "user" ? restoredUser.content : undefined, "skill-rendered context")
})

test("legacy message events without originalText still restore their content", () => {
    const legacyEvent: AgentEvent = {
        type: "message.ended", id: "message", sessionId: "session", timestamp: 1, seq: 1, runId: "run",
        payload: {messageId: "user-message", role: "user", content: [{partIndex: 0, kind: "text", text: "legacy prompt"}]},
    }
    const restored = SessionManager.inMemory()
    restoreHistory(restored, [legacyEvent])
    const [message] = restored.buildSessionContext().messages
    const content = message?.role === "user" ? message.content : undefined
    const text = Array.isArray(content) ? content.find(part => part.type === "text")?.text : content
    assert.equal(text, "legacy prompt")
})

test("agent core defaults unspecified user-input mode to steer", async () => {
    const agent = new InputCaptureAgent([])
    await agent.handleInput({kind: "user-input", prompt: "hello", attachments: [], mentions: []}, options)
    assert.deepEqual(agent.received, [{renderedText: "hello", originalText: "hello", mode: "steer"}])
})

test("mid-tool steer finishes foreground bash without auto-backgrounding, cancelled run, or post-reply wakeup", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-core-omp-steer-"))
    try {
        const agentOptions: AgentOptions = {
            cwd,
            setting: {
                revision: 1, protocol: "openai-responses", model: "gpt-5",
                contextWindow: 200_000, maxTokens: 32_000, thinkingLevel: "none",
            },
        }
        const agent = await CreateOhMyPiAgent("session-steer", agentOptions, [], {apiKey: "sk-test"})
        const core = (agent as unknown as {core: AgentSession}).core
        const usage = {
            input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
        }
        const contexts: string[] = []
        let modelCalls = 0
        core.agent.streamFn = (model, context) => {
            modelCalls += 1
            contexts.push(JSON.stringify(context.messages))
            const isFirst = modelCalls === 1
            const message: AssistantMessage = {
                role: "assistant",
                content: isFirst
                    ? [{
                        type: "toolCall",
                        id: "call_bash_1",
                        name: "bash",
                        arguments: {command: "sleep 0.25 && echo FOREGROUND_DONE"},
                    }]
                    : [{type: "text", text: "好的，我先停在这里"}],
                api: model.api,
                provider: model.provider,
                model: model.id,
                stopReason: isFirst ? "toolUse" : "stop",
                timestamp: Date.now(),
                usage,
            }
            const stream = createAssistantMessageEventStream()
            stream.push({type: "start", partial: message})
            stream.push({type: "done", reason: isFirst ? "toolUse" : "stop", message})
            stream.end()
            return stream
        }

        const events: AgentEvent[] = []
        let steerPromise: Promise<void> | undefined
        agent.subscribe(event => {
            events.push(event)
            if (event.type === "tool.execution.started" && event.payload.toolCallId === "call_bash_1" && !steerPromise) {
                core.setTodoPhases([{
                    name: "Old task",
                    tasks: [{content: "Inspect old module", status: "in_progress"}],
                }])
                steerPromise = agent.handleInput(userInput("等一下", "steer"), agentOptions)
            }
        })

        try {
            await agent.handleInput(userInput("看下 docs 目录", "steer"), agentOptions)
            assert.ok(steerPromise, "expected mid-tool steer to fire while bash was running")
            await steerPromise
            await agent.waitForEnd()
            await Bun.sleep(300)

            assert.equal(modelCalls, 2)
            assert.equal(core.asyncJobManager?.getRunningJobs().length ?? 0, 0)
            assert.deepEqual(core.getTodoPhases(), [{
                name: "Old task",
                tasks: [{content: "Inspect old module", status: "in_progress"}],
            }])

            const toolEnd = events.find(
                (event): event is Extract<AgentEvent, {type: "tool.execution.ended"}> =>
                    event.type === "tool.execution.ended" && event.payload.toolCallId === "call_bash_1",
            )
            assert.ok(toolEnd)
            assert.equal(toolEnd.payload.status, "succeeded")
            assert.match(JSON.stringify(toolEnd.payload.result), /FOREGROUND_DONE/)
            assert.doesNotMatch(JSON.stringify(toolEnd.payload.result), /backgrounded|async-result/i)

            assert.match(contexts[1] ?? "", /FOREGROUND_DONE/)
            assert.match(contexts[1] ?? "", /等一下/)
            assert.doesNotMatch(contexts.join("\n"), /Resume your work/i)

            const runStarts = events.filter(event => event.type === "run.started")
            const runEnds = events.filter(
                (event): event is Extract<AgentEvent, {type: "run.ended"}> => event.type === "run.ended",
            )
            const runPauses = events.filter(event => event.type === "run.paused")
            assert.equal(runStarts.length, 1)
            assert.equal(runEnds.length, 1)
            assert.equal(runPauses.length, 0)
            assert.equal(runEnds[0]?.payload.status, "succeeded")
            assert.equal(runEnds[0]?.runId, runStarts[0]?.runId)
        } finally {
            await agent.dispose()
        }
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("incomplete todos do not trigger stop-time continuation turns", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-core-omp-todo-"))
    try {
        const agentOptions: AgentOptions = {
            cwd,
            setting: {
                revision: 1, protocol: "openai-responses", model: "gpt-5",
                contextWindow: 200_000, maxTokens: 32_000, thinkingLevel: "none",
            },
        }
        const agent = await CreateOhMyPiAgent("session-todo", agentOptions, [], {apiKey: "sk-test"})
        const core = (agent as unknown as {core: AgentSession}).core
        let modelCalls = 0
        core.agent.streamFn = model => {
            modelCalls += 1
            const message: AssistantMessage = {
                role: "assistant",
                content: [{type: "text", text: "done"}],
                api: model.api,
                provider: model.provider,
                model: model.id,
                stopReason: "stop",
                timestamp: Date.now(),
                usage: {
                    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
                    cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
                },
            }
            const stream = createAssistantMessageEventStream()
            stream.push({type: "start", partial: message})
            stream.push({type: "done", reason: "stop", message})
            stream.end()
            return stream
        }

        try {
            core.setTodoPhases([{
                name: "Pending",
                tasks: [{content: "Still incomplete", status: "pending"}],
            }])
            await agent.handleInput(userInput("停下吧", "steer"), agentOptions)
            await agent.waitForEnd()
            assert.equal(modelCalls, 1)
        } finally {
            await agent.dispose()
        }
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})
