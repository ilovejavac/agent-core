import assert from "node:assert/strict"
import {mkdtemp, rm, writeFile} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join} from "node:path"
import test from "node:test"
import {createAssistantMessageEventStream, type AssistantMessage, type ImageContent, type Message} from "@oh-my-pi/pi-ai"
import type {AgentSession} from "@oh-my-pi/pi-coding-agent/session/agent-session"
import {SessionManager as OmpSessionManager} from "@oh-my-pi/pi-coding-agent/session/session-manager"
import {AbstractAgent} from "../src/agent/core.ts"
import {composeAttachmentPrompt} from "../src/agent/oh-my-pi/attachment-template.ts"
import {captureCompaction, restoreHistory} from "../src/agent/oh-my-pi/history.ts"
import {associateInput} from "../src/agent/oh-my-pi/input-marker.ts"
import {CreateOhMyPiAgent} from "../src/agent/oh-my-pi/index.ts"
import {
    createAgentLifeFromPersistence,
    createMemoryPersistence,
    createSessionStoreFromPersistence,
} from "../src/agent/store/index.ts"
import type {AgentEvent} from "../src/event.ts"
import {AgentSdk, type AgentOptions, type AgentSkill, type UserAttachment, type UserInput} from "../src/index.ts"
import {SessionManager} from "../src/session-manager.ts"

const VALID_PNG_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

const ZERO_USAGE = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
}

function makeOptions(cwd: string): AgentOptions {
    return {
        cwd,
        setting: {
            revision: 1,
            protocol: "openai-responses",
            model: "gpt-5",
            contextWindow: 200_000,
            maxTokens: 32_000,
            thinkingLevel: "none",
        },
    }
}

function makeUserInput(
    prompt: string,
    attachments: UserAttachment[] = [],
    mode?: UserInput["mode"],
): UserInput {
    return {
        kind: "user-input",
        ...(mode ? {mode} : {}),
        prompt,
        attachments,
        mentions: [],
    }
}

function stripSystemReminder(text: string): string {
    return text.replace(/^<system-reminder>[\s\S]*?<\/system-reminder>\s*/, "")
}

function userMessageTexts(messages: readonly Message[]): string[] {
    const texts: string[] = []
    for (const message of messages) {
        if (message.role !== "user") continue
        if (typeof message.content === "string") {
            texts.push(stripSystemReminder(message.content))
        } else {
            const joined = message.content
                .filter((part): part is {type: "text"; text: string} => part.type === "text")
                .map(part => part.text)
                .join("")
            texts.push(stripSystemReminder(joined))
        }
    }
    return texts
}

function userMessageImages(messages: readonly Message[]): ImageContent[][] {
    const imagesByMessage: ImageContent[][] = []
    for (const message of messages) {
        if (message.role !== "user") continue
        if (typeof message.content === "string") {
            imagesByMessage.push([])
        } else {
            imagesByMessage.push(
                message.content.filter((part): part is ImageContent => part.type === "image"),
            )
        }
    }
    return imagesByMessage
}

function streamSingleMessage(
    model: {api: AssistantMessage["api"]; provider: AssistantMessage["provider"]; id: string},
    content: AssistantMessage["content"],
    stopReason: "stop" | "toolUse" = "stop",
) {
    const message: AssistantMessage = {
        role: "assistant",
        content,
        api: model.api,
        provider: model.provider,
        model: model.id,
        stopReason,
        timestamp: Date.now(),
        usage: ZERO_USAGE,
    }
    const stream = createAssistantMessageEventStream()
    stream.push({type: "start", partial: message})
    stream.push({type: "done", reason: stopReason, message})
    stream.end()
    return stream
}

test("OMP injects images natively and adds skill content before the caller's attachment template", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-core-omp-image-native-"))
    try {
        const pngPath = join(cwd, "screenshot.png")
        const docPath = join(cwd, `report "Q1" [2026].txt`)
        await writeFile(pngPath, Buffer.from(VALID_PNG_BASE64, "base64"))
        await writeFile(docPath, "REAL_DOC_BODY_42", "utf8")

        const skill: AgentSkill = {
            name: "audit",
            path: "/skills/audit/SKILL.md",
            description: "Audit files",
            content: "Audit instructions",
        }
        const options = makeOptions(cwd)
        const agent = await CreateOhMyPiAgent("session-native-image", options, [skill], {apiKey: "sk-test"})
        const core = (agent as unknown as {core: AgentSession}).core
        const contexts: Message[][] = []
        core.agent.streamFn = (model, context) => {
            contexts.push(structuredClone(context.messages))
            return streamSingleMessage(model, [{type: "text", text: "done"}], "stop")
        }
        const events: AgentEvent[] = []
        agent.subscribe(event => events.push(event))
        const screenshot = {index: 0, name: "screenshot.png", path: pngPath, mime: "image/png", detail: ""}
        const mixedAttachments = [screenshot, {index: 1, name: `report "Q1" [2026].txt`, path: docPath, mime: "text/plain", detail: "季度报告"}]
        const imageOnlyPrompt = composeAttachmentPrompt("", [screenshot])
        const mixedPrompt = composeAttachmentPrompt("[$audit](/skills/audit/SKILL.md)\n结合截图和报告分析", mixedAttachments)

        try {
            await agent.handleInput(makeUserInput("", [screenshot]), options)
            await agent.waitForEnd()

            await agent.handleInput(makeUserInput(mixedPrompt, mixedAttachments), options)
            await agent.waitForEnd()

            assert.equal(contexts.length, 2)
            assert.doesNotMatch(JSON.stringify(contexts), /agent-core-input:/)

            // Turn 1: image passed natively in user message content + OMP source path notice
            const turn1Json = JSON.stringify(contexts[0])
            assert.ok(turn1Json.includes(pngPath), "OMP native image source notice should carry image path")
            const turn1Images = userMessageImages(contexts[0]!)
            const turn1ImageMsgIdx = turn1Images.findIndex(imgs => imgs.length > 0)
            assert.ok(turn1ImageMsgIdx >= 0, "expected native ImageContent block in Turn 1 user message")
            assert.match(turn1Images[turn1ImageMsgIdx]![0]?.mimeType ?? "", /^image\/(png|webp)$/)
            assert.ok((turn1Images[turn1ImageMsgIdx]![0]?.data.length ?? 0) > 0)
            assert.equal(userMessageTexts(contexts[0]!)[turn1ImageMsgIdx], imageOnlyPrompt)

            const turn2Texts = userMessageTexts(contexts[1]!)
            const turn2Images = userMessageImages(contexts[1]!)
            const mixedText = turn2Texts.at(-1) ?? ""
            const mixedImages = turn2Images.at(-1) ?? []
            assert.equal(mixedImages.length, 1)
            assert.match(mixedImages[0]?.mimeType ?? "", /^image\/(png|webp)$/)
            assert.equal(mixedText, `# Skills\n\n## 1. audit\n\n- Path: \`/skills/audit/SKILL.md\`\n\nAudit instructions\n\n---\n\n${mixedPrompt}`)

            // Events: exact originalText + image part preserved for history restoration
            const userEnded = events.filter(
                (event): event is Extract<AgentEvent, {type: "message.ended"}> =>
                    event.type === "message.ended" && event.payload.role === "user",
            )
            assert.equal(userEnded.length, 2)
            assert.equal(userEnded[0]?.payload.role === "user" ? userEnded[0].payload.originalText : undefined, imageOnlyPrompt)
            assert.ok(userEnded[0]?.payload.content?.some(part => part.kind === "image" && /^image\/(png|webp)$/.test(part.mimeType)))
            assert.equal(userEnded[1]?.payload.role === "user" ? userEnded[1].payload.originalText : undefined, mixedPrompt)
            assert.ok(userEnded[1]?.payload.content?.some(part => part.kind === "image" && /^image\/(png|webp)$/.test(part.mimeType)))

            // Restoring user image event keeps image content intact
            const restored = OmpSessionManager.inMemory()
            restoreHistory(restored, [userEnded[0]!])
            const restoredImgs = userMessageImages(restored.buildSessionContext().messages as Message[])
            assert.match(restoredImgs[0]?.[0]?.mimeType ?? "", /^image\/(png|webp)$/)
        } finally {
            await agent.dispose()
        }
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("OMP captures non-image attachments-only and mixed inputs, and reads a real local file via read tool", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-core-attachment-e2e-"))
    try {
        const realFileName = `report "Q1" [2026].txt`
        const realFilePath = join(cwd, realFileName)
        const fileBody = "SECRET_ATTACHMENT_TOKEN_98765\nSecond line of real attachment."
        await writeFile(realFilePath, fileBody, "utf8")

        const secondFilePath = join(cwd, "data.csv")
        await writeFile(secondFilePath, "col1,col2\n1,2\n", "utf8")

        const options = makeOptions(cwd)
        const agent = await CreateOhMyPiAgent("session-attachment-e2e", options, [], {apiKey: "sk-test"})
        const core = (agent as unknown as {core: AgentSession}).core

        const capturedContexts: Message[][] = []
        const files = [
            {index: 1, name: "data.csv", path: secondFilePath, mime: "text/csv", detail: "指标数据"},
            {index: 0, name: realFileName, path: realFilePath, mime: "text/plain", detail: ""},
        ]
        const notes = [{index: 0, name: 'notes "v2"\nline2.md', path: realFilePath, mime: "text/markdown", detail: "补充说明：重点看第一行"}]
        const request = "请结合上面内容分析这个说明"
        const fileOnlyPrompt = composeAttachmentPrompt("", files)
        const notesPrompt = composeAttachmentPrompt(request, notes)
        let callIndex = 0
        core.agent.streamFn = (model, context) => {
            callIndex += 1
            capturedContexts.push(structuredClone(context.messages))

            if (callIndex === 1) {
                const firstUserTexts = userMessageTexts(context.messages)
                assert.equal(firstUserTexts[0], fileOnlyPrompt)
                const targetPath = firstUserTexts[0]!.split("\n")[2]?.split(": ")[1]
                assert.equal(targetPath, realFilePath)
                return streamSingleMessage(
                    model,
                    [{type: "toolCall", id: "call_read_1", name: "read", arguments: {path: targetPath}}],
                    "toolUse",
                )
            }
            if (callIndex === 2) {
                return streamSingleMessage(model, [{type: "text", text: "已读取附件内容"}], "stop")
            }
            return streamSingleMessage(model, [{type: "text", text: "已处理混合请求"}], "stop")
        }

        const events: AgentEvent[] = []
        agent.subscribe(event => events.push(event))

        try {
            await agent.handleInput(makeUserInput("", files), options)
            await agent.waitForEnd()

            await agent.handleInput(makeUserInput(request, notes), options)
            await agent.waitForEnd()

            assert.equal(capturedContexts.length, 3)
            assert.doesNotMatch(JSON.stringify(capturedContexts), /agent-core-input:/)

            const turn1Users = userMessageTexts(capturedContexts[0]!)
            assert.deepEqual(turn1Users, [fileOnlyPrompt])
            assert.deepEqual(userMessageImages(capturedContexts[0]!), [[]])

            const toolResultMsg = capturedContexts[1]!.find(message => message.role === "toolResult")
            assert.ok(toolResultMsg, "expected toolResult in second model call context")
            assert.match(JSON.stringify(toolResultMsg), /SECRET_ATTACHMENT_TOKEN_98765/)

            const toolEnd = events.find(
                (event): event is Extract<AgentEvent, {type: "tool.execution.ended"}> =>
                    event.type === "tool.execution.ended" && event.payload.toolCallId === "call_read_1",
            )
            assert.ok(toolEnd)
            assert.equal(toolEnd.payload.status, "succeeded")
            assert.match(JSON.stringify(toolEnd.payload.result), /SECRET_ATTACHMENT_TOKEN_98765/)

            const turn2Users = userMessageTexts(capturedContexts[2]!)
            assert.deepEqual(turn2Users, [fileOnlyPrompt, notesPrompt])

            const userEnded = events.filter(
                (event): event is Extract<AgentEvent, {type: "message.ended"}> =>
                    event.type === "message.ended" && event.payload.role === "user",
            )
            assert.equal(userEnded.length, 2)
            assert.equal(userEnded[0]?.payload.role === "user" ? userEnded[0].payload.originalText : undefined, fileOnlyPrompt)
            assert.equal(
                userEnded[1]?.payload.role === "user" ? userEnded[1].payload.originalText : undefined,
                notesPrompt,
            )
            assert.doesNotMatch(JSON.stringify(userEnded), /agent-core-input:/)
        } finally {
            await agent.dispose()
        }
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("steer, followup, and aside keep attachments (native images and files) isolated without cross-talk", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-core-attachment-modes-"))
    try {
        const options = makeOptions(cwd)
        const asidePngPath = join(cwd, "aside-shot.png")
        await writeFile(asidePngPath, Buffer.from(VALID_PNG_BASE64, "base64"))

        // 1. Mid-turn steer with non-image attachment-only while Turn 1 is plain text
        {
            const agent = await CreateOhMyPiAgent("session-mode-steer", options, [], {apiKey: "sk-test"})
            const core = (agent as unknown as {core: AgentSession}).core
            const contexts: Message[][] = []
            let calls = 0
            core.agent.streamFn = (model, context) => {
                calls += 1
                contexts.push(structuredClone(context.messages))
                if (calls === 1) {
                    return streamSingleMessage(
                        model,
                        [{type: "toolCall", id: "call_steer_bash", name: "bash", arguments: {command: "sleep 0.2 && echo STEER_BG"}}],
                        "toolUse",
                    )
                }
                return streamSingleMessage(model, [{type: "text", text: "steer ack"}], "stop")
            }

            const events: AgentEvent[] = []
            let steerPromise: Promise<void> | undefined
            agent.subscribe(event => {
                events.push(event)
                if (event.type === "tool.execution.started" && event.payload.toolCallId === "call_steer_bash" && !steerPromise) {
                    steerPromise = agent.handleInput(
                        makeUserInput("", [
                            {index: 0, name: "steer-only.log", path: "/tmp/steer-only.log", mime: "text/plain", detail: "steer附件"},
                        ], "steer"),
                        options,
                    )
                }
            })

            try {
                await agent.handleInput(makeUserInput("纯文本首轮消息", [], "steer"), options)
                assert.ok(steerPromise, "expected mid-tool steer to trigger")
                await steerPromise
                await agent.waitForEnd()

                assert.equal(contexts.length, 2)
                assert.doesNotMatch(JSON.stringify(contexts), /agent-core-input:/)
                assert.deepEqual(userMessageTexts(contexts[0]!), ["纯文本首轮消息"])

                const secondCallUsers = userMessageTexts(contexts[1]!)
                assert.equal(secondCallUsers.length, 2)
                assert.equal(secondCallUsers[0], "纯文本首轮消息")
                const attachmentPrompt = composeAttachmentPrompt("", [
                    {index: 0, name: "steer-only.log", path: "/tmp/steer-only.log", mime: "text/plain", detail: ""},
                ])
                assert.equal(
                    secondCallUsers[1]?.replace(/^<system-notice>[\s\S]*?<\/system-notice>\n/, '').trimEnd(),
                    attachmentPrompt.trimEnd(),
                )

                const userEvents = events.filter(
                    (event): event is Extract<AgentEvent, {type: "message.ended"}> =>
                        event.type === "message.ended" && event.payload.role === "user",
                )
                assert.deepEqual(
                    userEvents.map(event => (event.payload.role === "user" ? event.payload.originalText : undefined)),
                    ["纯文本首轮消息", attachmentPrompt],
                )
            } finally {
                await agent.dispose()
            }
        }

        // 2. Mid-turn followup with attachment while Turn 1 has a different attachment
        {
            const agent = await CreateOhMyPiAgent("session-mode-followup", options, [], {apiKey: "sk-test"})
            const core = (agent as unknown as {core: AgentSession}).core
            const contexts: Message[][] = []
            let calls = 0
            core.agent.streamFn = (model, context) => {
                calls += 1
                contexts.push(structuredClone(context.messages))
                if (calls === 1) {
                    return streamSingleMessage(
                        model,
                        [{type: "toolCall", id: "call_fu_bash", name: "bash", arguments: {command: "sleep 0.2 && echo FU_DONE"}}],
                        "toolUse",
                    )
                }
                if (calls === 2) {
                    return streamSingleMessage(model, [{type: "text", text: "first turn done"}], "stop")
                }
                return streamSingleMessage(model, [{type: "text", text: "followup done"}], "stop")
            }

            const events: AgentEvent[] = []
            let followupPromise: Promise<void> | undefined
            agent.subscribe(event => {
                events.push(event)
                if (event.type === "tool.execution.started" && event.payload.toolCallId === "call_fu_bash" && !followupPromise) {
                    followupPromise = agent.handleInput(
                        makeUserInput("后续请看附件 B", [
                            {index: 0, name: "followup-b.csv", path: "/tmp/followup-b.csv", mime: "text/csv", detail: ""},
                        ], "followup"),
                        options,
                    )
                }
            })

            try {
                await agent.handleInput(
                    makeUserInput("先看附件 A", [
                        {index: 0, name: "turn1-a.json", path: "/tmp/turn1-a.json", mime: "application/json", detail: "第一轮"},
                    ], "steer"),
                    options,
                )
                assert.ok(followupPromise, "expected mid-tool followup to trigger")
                await followupPromise
                await agent.waitForEnd()

                assert.equal(contexts.length, 3)
                assert.doesNotMatch(JSON.stringify(contexts), /agent-core-input:/)
                assert.doesNotMatch(JSON.stringify(contexts[0]), /followup-b\.csv/)
                assert.doesNotMatch(JSON.stringify(contexts[1]), /followup-b\.csv/)

                const call3Users = userMessageTexts(contexts[2]!)
                assert.equal(call3Users.length, 2)
                const expected = [
                    composeAttachmentPrompt("先看附件 A", [{index: 0, name: "turn1-a.json", path: "/tmp/turn1-a.json", mime: "application/json", detail: ""}]),
                    composeAttachmentPrompt("后续请看附件 B", [{index: 0, name: "followup-b.csv", path: "/tmp/followup-b.csv", mime: "text/csv", detail: ""}]),
                ]
                assert.deepEqual(call3Users, expected)

                const userEvents = events.filter(
                    (event): event is Extract<AgentEvent, {type: "message.ended"}> =>
                        event.type === "message.ended" && event.payload.role === "user",
                )
                assert.deepEqual(
                    userEvents.map(event => (event.payload.role === "user" ? event.payload.originalText : undefined)),
                    expected,
                )
            } finally {
                await agent.dispose()
            }
        }

        // 3. Mid-turn aside with native PNG + non-image attachment while Turn 1 is plain text
        {
            const agent = await CreateOhMyPiAgent("session-mode-aside", options, [], {apiKey: "sk-test"})
            const core = (agent as unknown as {core: AgentSession}).core
            const contexts: Message[][] = []
            let calls = 0
            core.agent.streamFn = (model, context) => {
                calls += 1
                contexts.push(structuredClone(context.messages))
                if (calls === 1) {
                    return streamSingleMessage(
                        model,
                        [{type: "toolCall", id: "call_aside_bash", name: "bash", arguments: {command: "sleep 0.2 && echo ASIDE_TOOL"}}],
                        "toolUse",
                    )
                }
                return streamSingleMessage(model, [{type: "text", text: "aside ack"}], "stop")
            }

            const events: AgentEvent[] = []
            let asidePromise: Promise<void> | undefined
            agent.subscribe(event => {
                events.push(event)
                if (event.type === "tool.execution.started" && event.payload.toolCallId === "call_aside_bash" && !asidePromise) {
                    asidePromise = agent.handleInput(
                        makeUserInput("", [
                            {index: 0, name: "aside-shot.png", path: asidePngPath, mime: "image/png", detail: ""},
                            {index: 1, name: "aside-note.txt", path: "/tmp/aside-note.txt", mime: "text/plain", detail: "旁路补充"},
                        ], "aside"),
                        options,
                    )
                }
            })

            try {
                await agent.handleInput(makeUserInput("主流程纯文本", [], "steer"), options)
                assert.ok(asidePromise, "expected mid-tool aside to trigger")
                await asidePromise
                await agent.waitForEnd()

                assert.ok(contexts.length >= 2)
                assert.doesNotMatch(JSON.stringify(contexts), /agent-core-input:/)
                assert.deepEqual(userMessageTexts(contexts[0]!), ["主流程纯文本"])
                assert.deepEqual(userMessageImages(contexts[0]!), [[]])

                const finalUsers = userMessageTexts(contexts.at(-1)!)
                const finalImages = userMessageImages(contexts.at(-1)!)
                assert.equal(finalUsers[0], "主流程纯文本")
                assert.equal(finalImages[0]?.length, 0)
                const attachmentPrompt = composeAttachmentPrompt("", [
                    {index: 0, name: "aside-shot.png", path: asidePngPath, mime: "image/png", detail: ""},
                    {index: 1, name: "aside-note.txt", path: "/tmp/aside-note.txt", mime: "text/plain", detail: ""},
                ])
                assert.equal(finalUsers.at(-1), attachmentPrompt)
                assert.equal(finalImages.at(-1)?.length, 1)
                assert.match(finalImages.at(-1)?.[0]?.mimeType ?? "", /^image\/(png|webp)$/)

                const userEvents = events.filter(
                    (event): event is Extract<AgentEvent, {type: "message.ended"}> =>
                        event.type === "message.ended" && event.payload.role === "user",
                )
                assert.deepEqual(
                    userEvents.map(event => (event.payload.role === "user" ? event.payload.originalText : undefined)),
                    ["主流程纯文本", attachmentPrompt],
                )
            } finally {
                await agent.dispose()
            }
        }
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("SessionManager preserves attachments through pending queue and generates titles via Agent Core title pipeline", async () => {
    const store = createSessionStoreFromPersistence(createMemoryPersistence())
    const life = createAgentLifeFromPersistence(createMemoryPersistence())
    const agentReceived = Promise.withResolvers<UserInput>()
    const titleInputs: string[] = []

    const manager = new SessionManager(
        store,
        life,
        async () => new (class extends AbstractAgent {
            constructor() { super("s-attach-title") }
            override async handleInput(input: UserInput | Exclude<import("../src/model.ts").UserOperation, UserInput>) {
                if (input.kind === "user-input") agentReceived.resolve(input)
            }
            async waitForEnd() {}
            subscribe() { return () => undefined }
            protected override async sendUserInput() {}
            protected override async handleControlInput() {}
            protected override async doDispose() {}
        })(),
        undefined,
        {
            titleGenerator: async input => {
                titleInputs.push(input)
                return {title: "Q1预算表分析"}
            },
        },
    )

    try {
        const attachment: UserAttachment = {
            index: 0,
            name: "Q1预算表.xlsx",
            path: "/tmp/uploads/abc123.xlsx",
            mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            detail: "",
        }
        const prompt = composeAttachmentPrompt("", [attachment])
        const submitResult = await manager.submit({
            session: "s-attach-title",
            options: makeOptions(process.cwd()),
            credentials: {apiKey: "sk-test"},
            title: true,
            operation: makeUserInput(prompt, [attachment]),
        })

        assert.ok(submitResult.title)
        assert.deepEqual(await submitResult.title, {title: "Q1预算表分析"})
        assert.deepEqual(titleInputs, ["附件: Q1预算表.xlsx"])

        const delivered = await agentReceived.promise
        assert.equal(delivered.prompt, prompt)
        assert.deepEqual(delivered.attachments, [attachment])
    } finally {
        await manager.close("s-attach-title")
    }
})

test("compaction and history restoration preserve attachment context without markers or originalText leakage", () => {
    const rendered = composeAttachmentPrompt("", [
        {index: 0, name: "trace.log", path: "/tmp/trace.log", mime: "text/plain", detail: "错误日志"},
    ])
    const originals = new Map<string, string>()
    const correlated = associateInput(rendered, rendered, originals)

    const source = OmpSessionManager.inMemory()
    const userEntryId = source.appendMessage({role: "user", content: correlated.prompt, timestamp: 1})
    source.appendCompaction("summary", undefined, userEntryId, 100)
    const snapshot = captureCompaction(source)

    assert.ok(snapshot)
    const snapshotUser = snapshot.find(entry => entry.type === "message" && entry.message.role === "user")
    assert.ok(snapshotUser?.type === "message" && snapshotUser.message.role === "user")
    assert.equal(snapshotUser.message.content, rendered)
    assert.equal(JSON.stringify(snapshot).includes("agent-core-input:"), false)
    assert.equal(JSON.stringify(snapshot).includes("originalText"), false)

    const history: AgentEvent[] = [
        {
            type: "context.compaction.result",
            id: "checkpoint",
            sessionId: "s-restore",
            timestamp: 2,
            seq: 1,
            payload: {
                compactionId: "c1",
                trigger: "manual",
                sdk: AgentSdk.OhMyPi,
                entries: JSON.parse(JSON.stringify(snapshot)),
            },
        },
        {
            type: "message.ended",
            id: "u2",
            sessionId: "s-restore",
            runId: "r1",
            timestamp: 3,
            seq: 2,
            payload: {
                messageId: "m-u2",
                role: "user",
                content: [{partIndex: 0, kind: "text", text: "纯文本恢复消息"}],
                originalText: "纯文本恢复消息",
            },
        },
    ]

    const restored = OmpSessionManager.inMemory()
    restoreHistory(restored, history)
    const restoredUsers = userMessageTexts(restored.buildSessionContext().messages as Message[])
    assert.deepEqual(restoredUsers, [rendered, "纯文本恢复消息"])
})
