import assert from "node:assert/strict"
import test from "node:test"
import type {Api, AssistantMessage, Context, Model, SimpleStreamOptions} from "@oh-my-pi/pi-ai"
import {
    DEFAULT_TITLE_PROMPT,
    MAX_TITLE_INPUT_CHARS,
    extractTitleInput,
    generateOhMyPiTitle,
    sanitizeGeneratedTitle,
} from "../src/agent/oh-my-pi/title.ts"
import type {AgentOptions} from "../src/model.ts"

const baseOptions: AgentOptions = {
    cwd: process.cwd(),
    setting: {
        revision: 1,
        protocol: "openai-responses",
        model: "gpt-5",
        contextWindow: 200_000,
        maxTokens: 16_000,
        thinkingLevel: "high",
    },
}

function makeAssistantMessage(
    model: Model<Api>,
    content: AssistantMessage["content"],
    overrides?: Partial<AssistantMessage>,
): AssistantMessage {
    return {
        role: "assistant",
        content,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
            input: 10,
            output: 5,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 15,
            cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
        },
        stopReason: "stop",
        timestamp: Date.now(),
        ...overrides,
    }
}

test("extractTitleInput trims prompt, truncates by code points, and falls back to attachments/mentions", () => {
    assert.equal(
        extractTitleInput({
            kind: "user-input",
            prompt: "  帮我排查内存泄漏  ",
            attachments: [],
            mentions: [],
        }),
        "帮我排查内存泄漏",
    )

    const longEmojiPrompt = "🔥".repeat(MAX_TITLE_INPUT_CHARS + 25)
    const truncated = extractTitleInput({
        kind: "user-input",
        prompt: longEmojiPrompt,
        attachments: [],
        mentions: [],
    })
    assert.ok(truncated)
    assert.equal(Array.from(truncated).length, MAX_TITLE_INPUT_CHARS)
    assert.equal(truncated.includes("\uFFFD"), false)

    assert.equal(
        extractTitleInput({
            kind: "user-input",
            prompt: "   ",
            attachments: [{index: 0, name: "heap.heapsnapshot", path: "/tmp/heap.heapsnapshot", detail: "堆快照文件", mime: "application/octet-stream"}],
            mentions: [{name: "review", path: "/skills/review/SKILL.md"}],
        }),
        "附件: 堆快照文件\n提及: review",
    )

    assert.equal(
        extractTitleInput({
            kind: "user-input",
            prompt: "",
            attachments: [
                {index: 1, name: "b.png", path: "/tmp/upload-2.png", detail: "", mime: "image/png"},
                {index: 0, name: "Q1预算.xlsx", path: "/tmp/upload-1.xlsx", detail: "   ", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"},
            ],
            mentions: [],
        }),
        "附件: Q1预算.xlsx\n附件: b.png",
    )

    assert.equal(
        extractTitleInput({
            kind: "user-input",
            prompt: "   ",
            attachments: [],
            mentions: [],
        }),
        undefined,
    )

    assert.equal(extractTitleInput({kind: "user-interrupt"}), undefined)
    assert.equal(extractTitleInput({kind: "user-compact"}), undefined)
})

test("sanitizeGeneratedTitle cleans thinking blocks, tags, prefixes, and outer quotes", () => {
    assert.equal(sanitizeGeneratedTitle('  "排查内存泄漏"  '), "排查内存泄漏")
    assert.equal(sanitizeGeneratedTitle("《Bun 测试配置指南》"), "Bun 测试配置指南")
    assert.equal(sanitizeGeneratedTitle("标题：TypeScript 类型收窄\n补充说明"), "TypeScript 类型收窄")
    assert.equal(sanitizeGeneratedTitle("# Configure Redis Lock"), "Configure Redis Lock")
    assert.equal(
        sanitizeGeneratedTitle("<think>\n分析用户意图...\n</think>\n<title>“会话锁超时处理”</title>"),
        "会话锁超时处理",
    )
    assert.equal(sanitizeGeneratedTitle('"foo" vs "bar"'), '"foo" vs "bar"')
    assert.equal(sanitizeGeneratedTitle("<think>只有思考没有正文</think>"), undefined)
    assert.equal(sanitizeGeneratedTitle("   \n  "), undefined)
})

test("generateOhMyPiTitle reuses turn model & credentials while forcing low thinking mode", async () => {
    let capturedModel: Model<Api> | undefined
    let capturedContext: Context | undefined
    let capturedOptions: SimpleStreamOptions | undefined

    const result = await generateOhMyPiTitle(
        "项目用的是什么运行时？",
        baseOptions,
        {apiKey: "sk-title-key"},
        undefined,
        {
            complete: async (model, context, options) => {
                capturedModel = model
                capturedContext = context
                capturedOptions = options
                return makeAssistantMessage(model, [
                    {type: "thinking", thinking: "用户询问项目运行时"},
                    {type: "text", text: "“项目运行时查询”"},
                ])
            },
        },
    )

    assert.deepEqual(result, {title: "项目运行时查询"})
    assert.equal(capturedModel?.provider, "openai")
    assert.equal(capturedModel?.id, "gpt-5")
    assert.deepEqual(capturedContext?.systemPrompt, [DEFAULT_TITLE_PROMPT])
    assert.equal(capturedContext?.tools, undefined)
    assert.equal(capturedContext?.messages.length, 1)
    assert.equal(capturedOptions?.apiKey, "sk-title-key")
    assert.equal(capturedOptions?.reasoning, "low")
    assert.equal(capturedOptions?.hideThinkingSummary, true)
})

test("generateOhMyPiTitle supports custom gateway baseurl and custom title prompt override", async () => {
    let capturedModel: Model<Api> | undefined
    let capturedPrompt: string[] | undefined

    const result = await generateOhMyPiTitle(
        "Deploy worker to Cloudflare",
        {
            cwd: process.cwd(),
            setting: {
                ...baseOptions.setting,
                protocol: "anthropic-messages",
                model: "private-claude",
                baseurl: "https://gateway.invalid/anthropic",
                thinkingLevel: "none",
            },
        },
        {apiKey: "sk-gateway"},
        "只输出三个英文单词作为标题",
        {
            complete: async (model, context, options) => {
                capturedModel = model
                capturedPrompt = context.systemPrompt
                assert.equal(options?.reasoning, "low")
                assert.equal(options?.apiKey, "sk-gateway")
                return makeAssistantMessage(model, [{type: "text", text: "Cloudflare Worker Deploy"}])
            },
        },
    )

    assert.deepEqual(result, {title: "Cloudflare Worker Deploy"})
    assert.equal(capturedModel?.api, "anthropic-messages")
    assert.equal(capturedModel?.id, "private-claude")
    assert.equal(capturedModel?.baseUrl, "https://gateway.invalid/anthropic")
    assert.deepEqual(capturedPrompt, ["只输出三个英文单词作为标题"])
})

test("generateOhMyPiTitle captures provider errors, empty responses, invalid configs, and timeouts without rejecting", async () => {
    const providerError = await generateOhMyPiTitle(
        "测试错误响应",
        baseOptions,
        {apiKey: "sk-test"},
        undefined,
        {
            complete: async model => makeAssistantMessage(model, [], {
                stopReason: "error",
                errorMessage: "401 Unauthorized",
            }),
        },
    )
    assert.equal(providerError.title, undefined)
    assert.match(providerError.error?.message ?? "", /401 Unauthorized/)

    const emptyOutput = await generateOhMyPiTitle(
        "测试空响应",
        baseOptions,
        {apiKey: "sk-test"},
        undefined,
        {
            complete: async model => makeAssistantMessage(model, [{type: "text", text: "   "}]),
        },
    )
    assert.equal(emptyOutput.title, undefined)
    assert.match(emptyOutput.error?.message ?? "", /未返回有效标题/)

    const invalidModel = await generateOhMyPiTitle(
        "测试未知模型",
        {
            ...baseOptions,
            setting: {...baseOptions.setting, model: "non-existent-model-xyz"},
        },
        {apiKey: "sk-test"},
    )
    assert.equal(invalidModel.title, undefined)
    assert.match(invalidModel.error?.message ?? "", /找不到与/)

    const timedOut = await generateOhMyPiTitle(
        "测试超时中止",
        baseOptions,
        {apiKey: "sk-test"},
        undefined,
        {
            timeoutMs: 25,
            complete: async (_model, _context, options) => {
                await new Promise<void>((_resolve, reject) => {
                    options?.signal?.addEventListener("abort", () => {
                        reject(options.signal?.reason ?? new Error("aborted"))
                    }, {once: true})
                })
                throw new Error("unreachable")
            },
        },
    )
    assert.equal(timedOut.title, undefined)
    assert.match(timedOut.error?.message ?? "", /标题生成超时/)
})
