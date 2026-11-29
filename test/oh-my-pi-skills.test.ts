import assert from "node:assert/strict"
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join} from "node:path"
import test from "node:test"
import {loadConfiguredSkills} from "../src/agent/oh-my-pi/skills.ts"

test("session skills come only from the configured directory", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-core-skills-"))
    try {
        for (const [root, name] of [["selected", "review"], ["selected", "lint"], [".omp/skills", "ambient"]] as const) {
            const dir = join(cwd, root, name)
            await mkdir(dir, {recursive: true})
            await writeFile(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Test ${name}\n---\nInstructions`)
        }
        for (const path of ["selected", join(cwd, "selected")]) {
            const skills = await loadConfiguredSkills(cwd, path)
            assert.deepEqual(skills.map(skill => skill.name), ["lint", "review"])
        }
        assert.deepEqual(await loadConfiguredSkills(cwd), [])
        assert.deepEqual(await loadConfiguredSkills(cwd, ""), [])
        await assert.rejects(loadConfiguredSkills(cwd, "missing"), /missing/)
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})
