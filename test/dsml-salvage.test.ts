import assert from "node:assert/strict"
import test from "node:test"
import type {AssistantMessage} from "@oh-my-pi/pi-ai"
import {
    installDsmlStreamSalvage,
    salvageAssistantMessage,
    salvageDsmlCalls,
} from "../src/agent/oh-my-pi/dsml-salvage.ts"

const args = (calls: {name: string, args: Record<string, unknown>}[] | undefined) =>
    calls?.map(call => [call.name, call.args])

test("salvages a complete invoke when the envelope wrapper is missing", () => {
    const text = "<｜DSML｜invoke name=\"read\">\n"
        + "<｜DSML｜parameter name=\"path\" string=\"true\">a.json</｜DSML｜parameter>\n"
        + "</｜DSML｜invoke>"
    const salvaged = salvageDsmlCalls(text)
    assert.deepEqual(args(salvaged?.calls), [["read", {path: "a.json"}]])
    assert.equal(salvaged?.text.trim(), "")
})

test("salvages a call whose opener collapsed to a bare tool-name line", () => {
    const text = "read\n<｜DSML｜parameter name=\"path\" string=\"true\">a.json</｜DSML｜parameter>\n"
        + "</｜DSML｜invoke>"
    const salvaged = salvageDsmlCalls(text)
    assert.deepEqual(args(salvaged?.calls), [["read", {path: "a.json"}]])
    assert.equal(salvaged?.text.trim(), "")
})

test("salvages a call whose last parameter never closed", () => {
    const salvaged = salvageDsmlCalls("<｜DSML｜invoke name=\"grep\">\n"
        + "<｜DSML｜parameter name=\"pattern\" string=\"true\">TODO")
    assert.deepEqual(args(salvaged?.calls), [["grep", {pattern: "TODO"}]])
})

test("salvages calls ended by a misspelled template close token", () => {
    for (const close of ["</│tool▁call▁end｜>", "<◥tool▁call▁end｜>", "</｜DSML｜invoke>"]) {
        const salvaged = salvageDsmlCalls("<｜DSML｜tool_calls>\n<｜DSML｜invoke name=\"read\">\n"
            + `<｜DSML｜parameter name="path" string="true">a.json</｜DSML｜parameter>\n${close}`)
        assert.deepEqual(args(salvaged?.calls), [["read", {path: "a.json"}]], close)
        assert.equal(salvaged?.text.trim(), "", close)
    }
})

test("salvages two calls in one turn and parses json-valued parameters", () => {
    const text = "<｜DSML｜tool_calls>\n"
        + "<｜DSML｜invoke name=\"read\"><｜DSML｜parameter name=\"path\" string=\"true\">a.json</｜DSML｜parameter></｜DSML｜invoke>\n"
        + "<｜DSML｜invoke name=\"write\"><｜DSML｜parameter name=\"payload\" string=\"false\">{\"a\":1}</｜DSML｜parameter></｜DSML｜invoke>\n"
        + "</｜DSML｜tool_calls>"
    assert.deepEqual(args(salvageDsmlCalls(text)?.calls), [
        ["read", {path: "a.json"}],
        ["write", {payload: {a: 1}}],
    ])
})

test("salvages the V3 chat-template form of a call", () => {
    const text = "<｜tool▁calls▁begin｜>\n"
        + "<｜tool▁call▁begin｜>read<｜tool▁sep｜>{\"path\": \"a.json\"}<｜tool▁call▁end｜>\n"
        + "<｜tool▁calls▁end｜>"
    assert.deepEqual(args(salvageDsmlCalls(text)?.calls), [["read", {path: "a.json"}]])
    assert.equal(salvageDsmlCalls(text)?.text.trim(), "")
})

test("salvages the V3 form when every bar is misspelled", () => {
    const text = "<│tool▁calls▁begin│><│tool▁call▁begin│>read<│tool▁sep│>{\"path\":\"a.json\"}<│tool▁call▁end│>"
    assert.deepEqual(args(salvageDsmlCalls(text)?.calls), [["read", {path: "a.json"}]])
})

test("prose without tool-call markup is not a leak", () => {
    assert.equal(salvageDsmlCalls("The file has <b>bold</b> text."), undefined)
    assert.equal(salvageDsmlCalls("plain answer"), undefined)
})

test("markup quoted in a code fence or inline span is documentation, not a call", () => {
    const fenced = "Here is the format:\n```\n<｜DSML｜invoke name=\"read\">\n"
        + "<｜DSML｜parameter name=\"path\" string=\"true\">a.json</｜DSML｜parameter>\n</｜DSML｜invoke>\n```\nDone."
    assert.equal(salvageDsmlCalls(fenced, {tools: ["read"]}), undefined)
    assert.equal(salvageDsmlCalls("Write `<｜DSML｜parameter name=\"path\">` to call it.", {tools: ["read"]}), undefined)
})

test("a recovered call must name a tool the request offered", () => {
    const text = "<｜DSML｜invoke name=\"nonexistent\">\n"
        + "<｜DSML｜parameter name=\"path\" string=\"true\">a.json</｜DSML｜parameter>\n</｜DSML｜invoke>"
    assert.deepEqual(salvageDsmlCalls(text, {tools: ["read"]})?.calls, [])
    assert.deepEqual(args(salvageDsmlCalls(text, {tools: ["nonexistent"]})?.calls), [["nonexistent", {path: "a.json"}]])
    // Without a tool list the parser still recovers the call for offline replay.
    assert.deepEqual(args(salvageDsmlCalls(text)?.calls), [["nonexistent", {path: "a.json"}]])
})

test("an empty tool list is not a whitelist", () => {
    const text = "<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name=\"read\">\n"
        + "<｜｜DSML｜｜ parameter name=\"path\" string=\"true\">package.json</｜｜DSML｜｜ parameter>\n"
        + "</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>"
    assert.deepEqual(args(salvageDsmlCalls(text, {tools: []})?.calls), [["read", {path: "package.json"}]])
})

test("salvages the doubled-bar spelling captured from the live gateway", () => {
    const text = "\n\n<｜｜DSML｜｜ calls>\n"
        + "<｜｜DSML｜｜ invoke name=\"read\">\n"
        + "<｜｜DSML｜｜ parameter name=\"path\" string=\"true\">package.json</｜｜DSML｜｜ parameter>\n"
        + "</｜｜DSML｜｜ invoke>\n"
        + "<｜｜DSML｜｜ invoke name=\"read\">\n"
        + "<｜｜DSML｜｜ parameter name=\"path\" string=\"true\">tsconfig.json</｜｜DSML｜｜ parameter>\n"
        + "</｜｜DSML｜｜ invoke>\n"
        + "</｜｜DSML｜｜ calls>"
    assert.deepEqual(args(salvageDsmlCalls(text, {tools: ["read"]})?.calls), [
        ["read", {path: "package.json"}],
        ["read", {path: "tsconfig.json"}],
    ])
})

test("salvages the compact field spelling captured from the live gateway", () => {
    for (const tag of ["<｜tool▁call｜>", "<│tool▁call│>"]) {
        const salvaged = salvageDsmlCalls(`${tag}read{"path":"E:/dev/agent-core/src/buffer.ts:1-50"}`)
        assert.deepEqual(args(salvaged?.calls), [["read", {path: "E:/dev/agent-core/src/buffer.ts:1-50"}]], tag)
        assert.equal(salvaged?.text.trim(), "", tag)
    }
})

function assistant(content: AssistantMessage["content"]): AssistantMessage {
    return {
        role: "assistant", content, timestamp: 1,
        api: "openai-responses", provider: "gateway", model: "deepseek",
        usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
        stopReason: "stop",
    } as AssistantMessage
}

test("salvaging rewrites a text-only turn into a dispatchable tool call", () => {
    const message = assistant([{type: "text", text: "read\n<｜DSML｜parameter name=\"path\" string=\"true\">a.json"}])
    assert.equal(salvageAssistantMessage(message), true)
    assert.deepEqual(message.content.map(block => block.type), ["toolCall"])
    const call = message.content[0]!
    assert.equal(call.type === "toolCall" ? call.name : "", "read")
    assert.deepEqual(call.type === "toolCall" ? call.arguments : {}, {path: "a.json"})
    assert.equal(message.stopReason, "toolUse")
})

test("a turn that already carries calls is left to omp", () => {
    const message = assistant([{type: "toolCall", id: "call_1", name: "read", arguments: {path: "a"}}])
    assert.equal(salvageAssistantMessage(message), false)
})

test("the installed wrapper repairs the stream's final message before it settles", async () => {
    const leaked = () => assistant([{type: "text", text: "<｜DSML｜invoke name=\"read\">\n"
        + "<｜DSML｜parameter name=\"path\" string=\"true\">a.json"}])
    const agent = {
        streamFn: (_model: unknown, _context: unknown, _options: unknown) => {
            const message = leaked()
            const stream = {
                async *[Symbol.asyncIterator]() {
                    yield {type: "start" as const, partial: message}
                    yield {type: "done" as const, reason: "stop" as const, message}
                },
                async result() {
                    return message
                },
            }
            return stream
        },
    }
    const cleanup = installDsmlStreamSalvage(agent as never)
    const out = await agent.streamFn({identity: {class: "deepseek"}}, {tools: [{name: "read"}]}, undefined)
    const message = await out.result()
    assert.equal(message.stopReason, "toolUse")
    const call = message.content[0]!
    assert.equal(call.type === "toolCall" ? call.name : "", "read")
    cleanup()
})

test("non-DeepSeek models pass through without inspection", async () => {
    const message = assistant([{type: "text", text: "<｜DSML｜parameter name=\"path\" string=\"true\">a.json"}])
    let called = 0
    const agent = {
        streamFn: (_model: unknown, _context: unknown, _options: unknown) => {
            called++
            return {
                async *[Symbol.asyncIterator]() {
                    yield {type: "done" as const, reason: "stop" as const, message}
                },
                async result() {
                    return message
                },
            }
        },
    }
    const cleanup = installDsmlStreamSalvage(agent as never)
    const out = await agent.streamFn({identity: {class: "openai"}}, undefined, undefined)
    await out.result()
    assert.equal(called, 1)
    assert.equal(message.content[0]?.type, "text")
    cleanup()
})

test("a stream function that resolves asynchronously still salvages", async () => {
    const message = assistant([{type: "text", text: "<｜DSML｜invoke name=\"read\">\n"
        + "<｜DSML｜parameter name=\"path\" string=\"true\">a.json"}])
    const agent = {
        streamFn: async (_model: unknown, _context: unknown, _options: unknown) => ({
            async *[Symbol.asyncIterator]() {
                yield {type: "done" as const, reason: "stop" as const, message}
            },
            async result() {
                return message
            },
        }),
    }
    const cleanup = installDsmlStreamSalvage(agent as never)
    const out = await agent.streamFn({identity: {class: "deepseek"}}, {tools: [{name: "read"}]}, undefined)
    const settled = await out.result()
    assert.equal(settled.stopReason, "toolUse")
    cleanup()
})

const liveTools = [
    {
        name: "write",
        parameters: {
            type: "object",
            properties: {path: {type: "string"}, content: {type: "string"}},
            required: ["path", "content"],
        },
    },
    {
        name: "bash",
        parameters: {
            type: "object",
            properties: {command: {type: "string"}},
            required: ["command"],
        },
    },
    {
        name: "read",
        parameters: {
            type: "object",
            properties: {path: {type: "string"}},
            required: ["path"],
        },
    },
]

test("salvages the live <arg> multi-call spelling", () => {
    const text = "<｜tool▁calls><｜tool▁call>write"
        + "<arg>{\"path\":\"stat.js\",\"content\":\"const x = `y`;\"}</arg>"
        + "<arg>{\"command\":\"bun stat.js\"}</arg></tool>"
    const salvaged = salvageDsmlCalls(text, {tools: liveTools})
    assert.deepEqual(args(salvaged?.calls), [
        ["write", {path: "stat.js", content: "const x = `y`;"}],
        ["bash", {command: "bun stat.js"}],
    ])
    assert.equal(salvaged?.text.trim(), "")
})

test("salvages the live <arg_value> spelling when the block never closes", () => {
    const text = "<｜tool▁calls><｜tool▁call>bash<arg_value>{\"command\":\"echo hi\"}"
    const salvaged = salvageDsmlCalls(text, {tools: liveTools})
    assert.deepEqual(args(salvaged?.calls), [["bash", {command: "echo hi"}]])
    assert.equal(salvaged?.text.trim(), "")
})

test("salvages a bare compact call left after a healed call", () => {
    const text = "\n\nbash{\"command\":\"jq . blueprint.json\"}</tool▁calls▁end｜>"
    const salvaged = salvageDsmlCalls(text, {tools: ["bash"]})
    assert.deepEqual(args(salvaged?.calls), [["bash", {command: "jq . blueprint.json"}]])
    assert.equal(salvaged?.text.trim(), "")
})

test("appends a second call to a turn that already carries one", () => {
    const message = assistant([
        {type: "toolCall", id: "call_1", name: "bash", arguments: {command: "first"}},
        {type: "text", text: "\n\nbash{\"command\":\"second\"}</tool▁calls▁end｜>"},
    ])
    assert.equal(salvageAssistantMessage(message, {tools: ["bash"]}), true)
    assert.deepEqual(message.content.map(block => block.type), ["toolCall", "toolCall"])
    const second = message.content[1]!
    assert.deepEqual(second.type === "toolCall" ? second.arguments : {}, {command: "second"})
})

test("does not duplicate a call that was already healed", () => {
    const message = assistant([
        {type: "toolCall", id: "call_1", name: "read", arguments: {path: "a.json"}},
        {
            type: "text",
            text: "<｜DSML｜invoke name=\"read\">"
                + "<｜DSML｜parameter name=\"path\" string=\"true\">a.json</｜DSML｜parameter>"
                + "</｜DSML｜invoke>",
        },
    ])
    assert.equal(salvageAssistantMessage(message, {tools: ["read"]}), false)
})

test("an opener with no name or arguments is not turned into a call", () => {
    for (const text of ["<｜tool▁calls>", "<｜tool_calls><｜tool_call>", "<｜calls><｜tool_call>bash"]) {
        assert.deepEqual(salvageDsmlCalls(text, {tools: ["bash"]})?.calls, [], text)
    }
})

test("does not guess a tool for an unknown second argument block", () => {
    const text = "<｜tool▁calls><｜tool▁call>write"
        + "<arg>{\"path\":\"a\",\"content\":\"b\"}</arg>"
        + "<arg>{\"mystery\":1}</arg></tool>"
    assert.deepEqual(args(salvageDsmlCalls(text, {tools: liveTools})?.calls), [
        ["write", {path: "a", content: "b"}],
    ])
})

test("bare compact calls require the offered tool list", () => {
    assert.equal(salvageDsmlCalls("bash{\"command\":\"echo hi\"}"), undefined)
})
