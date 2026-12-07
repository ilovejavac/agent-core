import assert from "node:assert/strict"
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises"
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
