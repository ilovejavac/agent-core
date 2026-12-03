import assert from "node:assert/strict"
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises"
import {tmpdir} from "node:os"
import {dirname, join} from "node:path"
import test from "node:test"
import {createManagerBuilder} from "../src/index.ts"
import {createMemoryAgentLife, createMemoryPendingStore} from "../src/agent/store.ts"
import {loadSkills, renderSkillPrompt} from "../src/agent/skills.ts"
import type {AgentSkill} from "../src/model.ts"

async function createRoot(): Promise<string> {
    return mkdtemp(join(tmpdir(), "agent-core-catalog-"))
}

async function addSkill(root: string, relativePath: string, name: string, description = `Description for ${name}`): Promise<string> {
    const path = join(root, relativePath)
    await mkdir(dirname(path), {recursive: true})
    await writeFile(path, `---\nname: ${name}\ndescription: ${description}\n---\nInstructions for ${name}\n`)
    return path
}

test("loader requires an absolute readable directory", async () => {
    const root = await createRoot()
    try {
        await assert.rejects(loadSkills({skillsPath: "relative"}), /absolute skills directory/)
        await assert.rejects(loadSkills({skillsPath: join(root, "missing")}), /ENOENT/)
        await writeFile(join(root, "not-a-directory"), "file")
        await assert.rejects(loadSkills({skillsPath: join(root, "not-a-directory")}), /Expected a skills directory/)
    } finally {
        await rm(root, {recursive: true, force: true})
    }
})

test("loader preserves allow-list version selection and raw file content", async () => {
    const root = await createRoot()
    try {
        const olderPath = await addSkill(root, "review/1/SKILL.md", "review", "Old review")
        const latestPath = await addSkill(root, "review/2/SKILL.md", "review", "Latest review")
        await addSkill(root, "ignored/SKILL.md", "ignored")

        const catalog = await loadSkills({skillsPath: root, allowSkills: ["review:1", {review: "latest"}]})
        assert.equal(catalog.skills.length, 1)
        assert.equal(catalog.skills[0]?.path, olderPath)
        assert.equal(catalog.skills[0]?.content, await Bun.file(olderPath).text())

        const latest = await loadSkills({skillsPath: root, allowSkills: "review"})
        assert.equal(latest.skills[0]?.path, latestPath)
        assert.deepEqual(latest.warnings, [])
    } finally {
        await rm(root, {recursive: true, force: true})
    }
})

test("loader skips invalid selected skills and reports warnings", async () => {
    const root = await createRoot()
    try {
        const invalidPath = join(root, "invalid", "SKILL.md")
        await mkdir(dirname(invalidPath), {recursive: true})
        await writeFile(invalidPath, "---\nname: invalid\n---\nMissing description")
        await addSkill(root, "valid/SKILL.md", "valid")

        const catalog = await loadSkills({skillsPath: root})
        assert.deepEqual(catalog.skills.map(skill => skill.name), ["valid"])
        assert.equal(catalog.warnings.length, 1)
        assert.equal(catalog.warnings[0]?.path, invalidPath)
    } finally {
        await rm(root, {recursive: true, force: true})
    }
})

test("manager exposes the one global asynchronous catalog without a session", async () => {
    const root = await createRoot()
    try {
        const skillPath = await addSkill(root, "review/SKILL.md", "review")
        const store = {
            ...createMemoryPendingStore(),
            async load_history_from_store() { return [] },
            async append_history_to_store() {},
        }
        const manager = createManagerBuilder()
            .store(store)
            .life(createMemoryAgentLife())
            .skill({skillsPath: root})
            .build()

        const skills = await manager.getSkills()
        assert.equal(skills.length, 1)
        assert.equal(await manager.getSkill("review", skillPath), skills[0])
        assert.equal(await manager.getSkill("other", skillPath), undefined)
        assert.equal(await manager.getSkill("review", `${skillPath}.other`), undefined)
        assert.equal(await manager.getSkills(), skills)

        const emptyManager = createManagerBuilder()
            .store(store)
            .life(createMemoryAgentLife())
            .build()
        assert.deepEqual(await emptyManager.getSkills(), [])
    } finally {
        await rm(root, {recursive: true, force: true})
    }
})

test("manager builder chains memory defaults and setters", async () => {
    const manager = createManagerBuilder()
        .life(createMemoryAgentLife())
        .store({
            ...createMemoryPendingStore(),
            async load_history_from_store() { return [] },
            async append_history_to_store() {},
        })
        .skill()
        .build()

    assert.deepEqual(await manager.getSkills(), [])
    assert.deepEqual(await manager.getActiveSessions(), [])
})

test("prompt renderer injects first-occurrence skills once and preserves the request", () => {
    const skills: AgentSkill[] = [
        {name: "alpha", description: "Alpha", path: "/skills/alpha/SKILL.md", content: "alpha instructions"},
        {name: "beta", description: "Beta", path: "/skills/beta/SKILL.md", content: "beta instructions"},
    ]
    const prompt = "[$beta](/skills/beta/SKILL.md) then [$missing](/missing) [$alpha](/skills/alpha/SKILL.md) [$beta](/skills/beta/SKILL.md)"
    const rendered = renderSkillPrompt(prompt, skills)

    assert.ok(rendered.indexOf('<skill index="1">\n    <name>beta</name>') < rendered.indexOf('<skill index="2">\n    <name>alpha</name>'))
    assert.equal(rendered.match(/<name>beta<\/name>/g)?.length, 1)
    assert.equal(rendered.match(/<name>alpha<\/name>/g)?.length, 1)
    assert.ok(rendered.endsWith(`<user_request>\n${prompt}\n</user_request>`))
    assert.ok(rendered.includes('<path>/skills/beta/SKILL.md</path>\n    <instructions>\nbeta instructions\n    </instructions>'))
    assert.ok(rendered.includes("[$missing](/missing)"))
    assert.equal(renderSkillPrompt(prompt, []), prompt)
})

test("prompt renderer inserts skill and request strings directly into XML tags", () => {
    const skill: AgentSkill = {
        name: "review & verify",
        description: "Review",
        path: "/skills/review & verify/SKILL.md",
        content: "Keep <examples> intact and preserve ]]> exactly.",
    }
    const prompt = "[$review & verify](/skills/review & verify/SKILL.md)\nInspect <source> and preserve ]]> exactly."
    const rendered = renderSkillPrompt(prompt, [skill])

    assert.ok(rendered.includes("<name>review & verify</name>"))
    assert.ok(rendered.includes("<path>/skills/review & verify/SKILL.md</path>"))
    assert.ok(rendered.includes("Keep <examples> intact and preserve ]]> exactly."))
    assert.ok(rendered.endsWith(`<user_request>\n${prompt}\n</user_request>`))
})
