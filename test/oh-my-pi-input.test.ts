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
    const matchedText = "  [$review](/skills/review/SKILL.md)\ncheck\t "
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
            assert.match(JSON.stringify(userEvents), /# User Request/)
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
