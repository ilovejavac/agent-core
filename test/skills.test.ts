import assert from "node:assert/strict"
import {mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises"
import {tmpdir} from "node:os"
import {dirname, join} from "node:path"
import test from "node:test"
import {createManagerBuilder} from "../src/index.ts"
import {createMemoryPersistence} from "../src/agent/store/index.ts"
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

test("loader warns and returns an empty catalog for unreadable directories", async () => {
    const root = await createRoot()
    try {
        const relative = await loadSkills({skillsPath: "relative"})
        assert.deepEqual(relative.skills, [])
        assert.match(relative.warnings[0]?.message ?? "", /absolute skills directory/)

        const missing = await loadSkills({skillsPath: join(root, "missing")})
        assert.deepEqual(missing.skills, [])
        assert.match(missing.warnings[0]?.message ?? "", /ENOENT/)

        await writeFile(join(root, "not-a-directory"), "file")
        const file = await loadSkills({skillsPath: join(root, "not-a-directory")})
        assert.deepEqual(file.skills, [])
        assert.match(file.warnings[0]?.message ?? "", /Expected a skills directory/)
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
        assert.equal(catalog.skills[0]?.content, await readFile(olderPath, "utf8"))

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
        const manager = createManagerBuilder()
            .skill({skillsPath: root})
            .build()

        const skills = await manager.getSkills()
        assert.equal(skills.length, 1)
        assert.equal(await manager.getSkill("review", skillPath), skills[0])
        assert.equal(await manager.getSkill("other", skillPath), undefined)
        assert.equal(await manager.getSkill("review", `${skillPath}.other`), undefined)
        assert.equal(await manager.getSkills(), skills)

        const emptyManager = createManagerBuilder().build()
        assert.deepEqual(await emptyManager.getSkills(), [])
    } finally {
        await rm(root, {recursive: true, force: true})
    }
})

test("manager resolves a relative skillsPath against the agent directory", async () => {
    const root = await createRoot()
    try {
        const agentDir = join(root, "agent")
        await mkdir(agentDir, {recursive: true})
        const skillPath = await addSkill(agentDir, "skills/review/SKILL.md", "review")
        const manager = createManagerBuilder(agentDir)
            .skill({skillsPath: "skills"})
            .build()

        const skills = await manager.getSkills()
        assert.deepEqual(skills.map(skill => skill.name), ["review"])
        assert.equal(skills[0]?.path, skillPath)
    } finally {
        await rm(root, {recursive: true, force: true})
    }
})

test("manager builder chains persistence, lock, and skill setters with local defaults", async () => {
    const manager = createManagerBuilder()
        .persistence(createMemoryPersistence())
        .lockTimeout(1_000)
        .skill()
        .mcp()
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

    assert.ok(rendered.indexOf("## 1. beta\n\n- Path: `/skills/beta/SKILL.md`") <
        rendered.indexOf("## 2. alpha\n\n- Path: `/skills/alpha/SKILL.md`"))
    assert.equal(rendered.match(/## \d+\. beta\n/g)?.length, 1)
    assert.equal(rendered.match(/## \d+\. alpha\n/g)?.length, 1)
    assert.ok(rendered.endsWith(`# User Request\n\n${prompt}`))
    assert.ok(rendered.includes("- Path: `/skills/beta/SKILL.md`\n\nbeta instructions"))
    assert.ok(rendered.includes("[$missing](/missing)"))
    assert.equal(renderSkillPrompt(prompt, []), prompt)
})

test("prompt renderer inserts skill and request strings directly into the Markdown template", () => {
    const skill: AgentSkill = {
        name: "review & verify",
        description: "Review",
        path: "/skills/review & verify/SKILL.md",
        content: "Keep <examples> intact and preserve ]]> exactly.",
    }
    const prompt = "[$review & verify](/skills/review & verify/SKILL.md)\nInspect <source> and preserve ]]> exactly."
    const rendered = renderSkillPrompt(prompt, [skill])

    assert.ok(rendered.includes("## 1. review & verify"))
    assert.ok(rendered.includes("- Path: `/skills/review & verify/SKILL.md`"))
    assert.ok(rendered.includes("Keep <examples> intact and preserve ]]> exactly."))
    assert.ok(rendered.endsWith(`# User Request\n\n${prompt}`))
})
