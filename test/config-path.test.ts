import assert from "node:assert/strict"
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join} from "node:path"
import test from "node:test"
import {resolveConfigPath} from "../src/agent/config-path.ts"

test("config paths prefer an existing agent directory and fall back to cwd", async t => {
    const root = await mkdtemp(join(tmpdir(), "agent-core-config-path-"))
    t.after(() => rm(root, {recursive: true, force: true}))
    const agentDir = join(root, "agent")
    const cwd = join(root, "cwd")
    const missingAgentDir = join(root, "missing-agent")
    await mkdir(agentDir, {recursive: true})
    await mkdir(cwd, {recursive: true})

    assert.equal(
        await resolveConfigPath("config/mcp.json", {agentDir, cwd}),
        join(agentDir, "config/mcp.json"),
    )
    assert.equal(
        await resolveConfigPath("config/mcp.json", {agentDir: missingAgentDir, cwd}),
        join(cwd, "config/mcp.json"),
    )
    assert.equal(
        await resolveConfigPath("config/mcp.json", {cwd}),
        join(cwd, "config/mcp.json"),
    )

    const absolutePath = join(root, "absolute.json")
    assert.equal(await resolveConfigPath(absolutePath, {agentDir, cwd}), absolutePath)

    const agentFile = join(root, "agent-file")
    await writeFile(agentFile, "")
    assert.equal(
        await resolveConfigPath("config/mcp.json", {agentDir: agentFile, cwd}),
        join(cwd, "config/mcp.json"),
    )
})
