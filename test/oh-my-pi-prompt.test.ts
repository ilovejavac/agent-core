import assert from "node:assert/strict"
import {mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises"
import {join} from "node:path"
import {tmpdir} from "node:os"
import test from "node:test"
import {composeSystemPrompt, resolvePromptOptions} from "../src/agent/oh-my-pi/prompt.ts"

test("system prompt additions preserve the default prompt unless replacement is configured", () => {
    assert.deepEqual(
        composeSystemPrompt(["default one", "default two"], {append: "external append"}),
        ["default one", "default two", "external append"],
    )
})

test("system prompt replacement precedes external additions", () => {
    assert.deepEqual(
        composeSystemPrompt(["default"], {replace: "replacement", append: "external append"}),
        ["replacement", "external append"],
    )
})

test("prompt sources read relative and absolute file paths", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-prompt-"))
    const relativeFile = join(cwd, "relative.md")
    const absoluteFile = join(cwd, "absolute.md")
    await writeFile(relativeFile, " relative prompt \n")
    await writeFile(absoluteFile, " absolute prompt \n")
    try {
        const prompts = await resolvePromptOptions({
            replace: {path: "relative.md"},
            append: {path: absoluteFile},
        }, cwd)
        assert.deepEqual(prompts, {replace: "relative prompt", append: "absolute prompt"})
        assert.equal(await readFile(relativeFile, "utf8"), " relative prompt \n")
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("prompt relative paths prefer the agent directory and fall back to cwd", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-prompt-base-"))
    const agentDir = join(root, "agent")
    const cwd = join(root, "cwd")
    const missingAgentDir = join(root, "missing-agent")
    await mkdir(agentDir, {recursive: true})
    await mkdir(cwd, {recursive: true})
    await writeFile(join(agentDir, "prompt.md"), "agent prompt")
    await writeFile(join(cwd, "prompt.md"), "cwd prompt")
    try {
        assert.deepEqual(
            await resolvePromptOptions({append: {path: "prompt.md"}}, cwd, agentDir),
            {replace: undefined, append: "agent prompt"},
        )
        assert.deepEqual(
            await resolvePromptOptions({append: {path: "prompt.md"}}, cwd, missingAgentDir),
            {replace: undefined, append: "cwd prompt"},
        )
    } finally {
        await rm(root, {recursive: true, force: true})
    }
})
