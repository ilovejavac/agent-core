import assert from "node:assert/strict"
import test from "node:test"
import {
    SubmissionError,
    createManagerBuilder,
    type AgentEventDelivery,
    type SessionLock,
    type UserOperation,
} from "../src/index.ts"
import {AbstractAgent} from "../src/agent/core.ts"
import {
    createAgentLifeFromPersistence,
    createMemoryPersistence,
    createMemorySessionLock,
    createSessionStoreFromPersistence,
} from "../src/agent/store/index.ts"
import {SessionManager} from "../src/session-manager.ts"
import {submission, userInput} from "./helpers/session-fixtures.ts"

class FastNoopAgent extends AbstractAgent {
    readonly handled: UserOperation[] = []
    private readonly onPrompt?: (prompt: string) => void

    constructor(id: string, onPrompt?: (prompt: string) => void) {
        super(id)
        this.onPrompt = onPrompt
    }

    protected override async sendUserInput(_text: string, originalText: string) {
        this.onPrompt?.(originalText)
    }

    protected override async handleControlInput() {}
    override subscribe() { return () => {} }
    override async waitForEnd() {}
    protected override async doDispose() {}

    override async handleInput(input: UserOperation) {
        this.handled.push(input)
        await super.handleInput(input, {
            cwd: ".",
            setting: {
                revision: 1,
                protocol: "openai-responses",
                model: "test",
                contextWindow: 100,
                maxTokens: 100,
                thinkingLevel: "none",
            },
        })
    }
}

test("submit omits title promise when title is false/omitted, non-user-input, or empty input", async () => {
    const store = createSessionStoreFromPersistence(createMemoryPersistence())
    const life = createAgentLifeFromPersistence(createMemoryPersistence())
    let titleCalls = 0

    const manager = new SessionManager(
        store,
        life,
        async id => new FastNoopAgent(id),
        undefined,
        {
            titleGenerator: async () => {
                titleCalls++
                return {title: "不应触发"}
            },
        },
    )

    const defaultRes = await manager.submit(userInput("hello", "s-default"))
    assert.deepEqual(defaultRes, {})

    const falseRes = await manager.submit({...userInput("hello", "s-false"), title: false})
    assert.deepEqual(falseRes, {})

    const interruptRes = await manager.submit({
        ...submission({kind: "user-interrupt"}),
        session: "s-interrupt",
        title: true,
    })
    assert.deepEqual(interruptRes, {})

    const blankRes = await manager.submit({
        ...userInput("   ", "s-blank"),
        title: true,
    })
    assert.deepEqual(blankRes, {})

    assert.equal(titleCalls, 0)
    await manager.close("s-default")
    await manager.close("s-false")
    await manager.close("s-interrupt")
    await manager.close("s-blank")
})

test("submit with title: true does not block conversation, emits no title event, and persists nothing extra", async () => {
    const persistence = createMemoryPersistence()
    const store = createSessionStoreFromPersistence(persistence)
    const life = createAgentLifeFromPersistence(createMemoryPersistence())

    const agentHandledPrompt = Promise.withResolvers<string>()
    const releaseTitle = Promise.withResolvers<void>()
    const events: AgentEventDelivery[] = []
    let generatorInputs: Array<{input: string; apiKey: string}> = []

    const manager = new SessionManager(
        store,
        life,
        async id => new FastNoopAgent(id, prompt => agentHandledPrompt.resolve(prompt)),
        undefined,
        {
            titleGenerator: async (input, _options, credentials) => {
                generatorInputs.push({input, apiKey: credentials.apiKey})
                await releaseTitle.promise
                return {title: "异步生成的标题"}
            },
        },
    )

    const unbind = manager.bindListener("s-async", {
        async onEvent(evt) {
            events.push(evt)
        },
    })

    try {
        const result = await manager.submit({
            ...userInput("请分析这段代码的并发问题", "s-async", "sk-secret"),
            title: true,
        })
        assert.ok(result.title, "expected result.title promise")

        // Main agent conversation proceeds and finishes before title generation even resolves!
        const handled = await agentHandledPrompt.promise
        assert.equal(handled, "请分析这段代码的并发问题")

        let titleSettled = false
        void result.title.then(() => { titleSettled = true })
        await Promise.resolve()
        assert.equal(titleSettled, false)

        releaseTitle.resolve()
        const titleResult = await result.title
        assert.deepEqual(titleResult, {title: "异步生成的标题"})
        assert.deepEqual(generatorInputs, [{input: "请分析这段代码的并发问题", apiKey: "sk-secret"}])

        await manager.close("s-async")
        assert.deepEqual(events, [])
        assert.deepEqual(await manager.loadHistory("s-async"), [])
    } finally {
        unbind()
    }
})

test("title parameter is stripped from pending persistence and not triggered when enqueue fails", async () => {
    const persistence = createMemoryPersistence()
    const store = createSessionStoreFromPersistence(persistence)
    const baseLife = createAgentLifeFromPersistence(createMemoryPersistence())
    let titleCalls = 0

    // Simulate an already-alive remote owner so submit() enqueues into pending without consuming locally.
    await baseLife.report("s-remote", "remote-owner-1")

    const manager = new SessionManager(
        store,
        baseLife,
        async id => new FastNoopAgent(id),
        undefined,
        {
            titleGenerator: async () => {
                titleCalls++
                return {title: "远端入队标题"}
            },
        },
    )

    const okResult = await manager.submit({
        ...userInput("第一条消息", "s-remote", "sk-remote"),
        title: true,
    })
    assert.deepEqual(await okResult.title, {title: "远端入队标题"})
    assert.equal(titleCalls, 1)

    const pending = await manager.loadPending("s-remote")
    assert.equal(pending.length, 1)
    assert.equal("title" in (pending[0] as Record<string, unknown>), false)
    assert.equal("credentials" in (pending[0] as Record<string, unknown>), false)

    // Now verify that when acquiring the submit lock fails, title generation is NOT invoked.
    const failingLock: SessionLock = {
        async acquire() {
            throw new Error("redis lock down")
        },
    }
    const failingManager = new SessionManager(
        store,
        createAgentLifeFromPersistence(createMemoryPersistence()),
        async id => new FastNoopAgent(id),
        undefined,
        {
            lock: failingLock,
            titleGenerator: async () => {
                titleCalls++
                return {title: "不应在入队失败时调用"}
            },
        },
    )

    await assert.rejects(
        failingManager.submit({
            ...userInput("入队失败消息", "s-lock-fail", "sk-fail"),
            title: true,
        }),
        SubmissionError,
    )
    assert.equal(titleCalls, 1)
})

test("title promise never rejects even when titleGenerator throws", async () => {
    const store = createSessionStoreFromPersistence(createMemoryPersistence())
    const life = createAgentLifeFromPersistence(createMemoryPersistence())

    const manager = new SessionManager(
        store,
        life,
        async id => new FastNoopAgent(id),
        undefined,
        {
            lock: createMemorySessionLock(),
            titleGenerator: async () => {
                throw new Error("upstream 503")
            },
        },
    )

    const result = await manager.submit({
        ...userInput("触发异常的标题请求", "s-err"),
        title: true,
    })
    assert.ok(result.title)
    const settled = await result.title
    assert.equal(settled.title, undefined)
    assert.equal(settled.error?.message, "upstream 503")
    await manager.close("s-err")
})

test("SessionManager stays decoupled from concrete title implementations when titleGenerator is omitted", async () => {
    const store = createSessionStoreFromPersistence(createMemoryPersistence())
    const life = createAgentLifeFromPersistence(createMemoryPersistence())
    const manager = new SessionManager(store, life, async id => new FastNoopAgent(id))

    const withoutTitle = await manager.submit(userInput("默认不生成标题", "s-no-gen-1"))
    assert.deepEqual(withoutTitle, {})

    const withTitle = await manager.submit({...userInput("请求生成标题但未注入实现", "s-no-gen-2"), title: true})
    assert.ok(withTitle.title)
    const settled = await withTitle.title
    assert.equal(settled.title, undefined)
    assert.match(settled.error?.message ?? "", /未配置标题生成器/)

    await manager.close("s-no-gen-1")
    await manager.close("s-no-gen-2")
})

test("createManagerBuilder wires PromptOptions.title into live low-thinking gateway request", async () => {
    const capturedBodies: Array<Record<string, unknown>> = []
    const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
            const body = await req.json() as Record<string, unknown>
            capturedBodies.push(body)
            const sse = [
                `data: ${JSON.stringify({
                    id: "chatcmpl-1",
                    object: "chat.completion.chunk",
                    choices: [{index: 0, delta: {role: "assistant", content: "“自定义提示词标题”"}, finish_reason: null}],
                })}\n\n`,
                `data: ${JSON.stringify({
                    id: "chatcmpl-1",
                    object: "chat.completion.chunk",
                    choices: [{index: 0, delta: {}, finish_reason: "stop"}],
                    usage: {prompt_tokens: 10, completion_tokens: 5, total_tokens: 15},
                })}\n\n`,
                "data: [DONE]\n\n",
            ].join("")
            return new Response(sse, {
                headers: {"content-type": "text/event-stream"},
            })
        },
    })

    const lifePersistence = createMemoryPersistence()
    const life = createAgentLifeFromPersistence(lifePersistence)
    // Pre-mark session alive on another owner so submit() only enqueues and triggers title generation on this manager.
    await life.report("s-builder", "remote-owner")

    const manager = createManagerBuilder()
        .persistence({
            history: createMemoryPersistence(),
            pending: createMemoryPersistence(),
            life: lifePersistence,
        })
        .prompt({title: "请严格输出五个字的中文标题"})
        .build()

    try {
        const baseUrl = `http://127.0.0.1:${server.port}/v1`
        const res = await manager.submit({
            session: "s-builder",
            options: {
                cwd: process.cwd(),
                setting: {
                    revision: 1,
                    protocol: "openai-completions",
                    baseurl: baseUrl,
                    model: "gpt-5",
                    contextWindow: 128_000,
                    maxTokens: 4_096,
                    thinkingLevel: "high",
                },
            },
            credentials: {apiKey: "sk-builder-test"},
            title: true,
            operation: {
                kind: "user-input",
                prompt: "帮我设计一个分布式锁",
                attachments: [],
                mentions: [],
            },
        })

        assert.ok(res.title)
        const titleResult = await res.title
        assert.deepEqual(titleResult, {title: "自定义提示词标题"})
        assert.equal(capturedBodies.length, 1)
        const bodyJson = JSON.stringify(capturedBodies[0])
        assert.match(bodyJson, /请严格输出五个字的中文标题/)
        assert.equal(capturedBodies[0]?.reasoning_effort, "low")
    } finally {
        await server.stop(true)
    }
})
