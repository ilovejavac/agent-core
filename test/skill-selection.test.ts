import assert from "node:assert/strict"
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises"
import {tmpdir} from "node:os"
import {basename, dirname, isAbsolute, join, resolve} from "node:path"
import test from "node:test"
import type {SkillAllowList} from "../src/model.ts"
import {loadSkills} from "../src/agent/skills.ts"

type SkillSetting = {skillsPath?: string; allowSkills?: SkillAllowList}

async function loadConfiguredSkills(cwd: string, setting?: SkillSetting) {
    if (!setting?.skillsPath) return []
    const skillsPath = isAbsolute(setting.skillsPath) ? setting.skillsPath : resolve(cwd, setting.skillsPath)
    return (await loadSkills({skillsPath, allowSkills: setting.allowSkills})).skills
}

async function createRoot(): Promise<string> {
    const cwd = await mkdtemp(join(tmpdir(), "agent-core-skills-"))
    await mkdir(join(cwd, "selected"), {recursive: true})
    return cwd
}

async function addSkill(root: string, relativePath: string, name: string): Promise<void> {
    const filePath = join(root, relativePath)
    await mkdir(dirname(filePath), {recursive: true})
    await writeFile(filePath, `---\nname: ${name}\ndescription: Test ${name}\n---\nInstructions for ${name}`)
}

function selectedVersions(skills: Awaited<ReturnType<typeof loadConfiguredSkills>>): string[] {
    return skills.map(skill => basename(dirname(skill.path)))
}

test("missing skill config returns no skills and ignores the legacy top-level field", async () => {
    const cwd = await createRoot()
    try {
        await addSkill(cwd, "selected/review/SKILL.md", "review")
        assert.deepEqual(await loadConfiguredSkills(cwd), [])

        assert.deepEqual(await loadConfiguredSkills(cwd, {skillsPath: ""}), [])
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("absolute skillsPath works independently of cwd", async () => {
    const cwd = await createRoot()
    try {
        await addSkill(cwd, "selected/review/SKILL.md", "review")
        const skills = await loadConfiguredSkills(join(cwd, "unrelated-working-directory"), {
            skillsPath: join(cwd, "selected"),
        })
        assert.deepEqual(skills.map(skill => skill.name), ["review"])
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("missing skillsPath directory throws", async () => {
    const cwd = await createRoot()
    try {
        await assert.rejects(loadConfiguredSkills(cwd, {skillsPath: "missing"}), /ENOENT/)
        await assert.rejects(loadConfiguredSkills(cwd, {skillsPath: join(cwd, "missing")}), /ENOENT/)
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("skillsPath must be a directory when it exists", async () => {
    const cwd = await createRoot()
    try {
        await writeFile(join(cwd, "selected-file"), "")
        await assert.rejects(
            loadConfiguredSkills(cwd, {skillsPath: "selected-file"}),
            /Expected a skills directory/,
        )
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("default allowSkills loads flat skills and only the latest numeric version", async () => {
    const cwd = await createRoot()
    try {
        await addSkill(cwd, "selected/review/SKILL.md", "review")
        await addSkill(cwd, "selected/skill-a/01/SKILL.md", "skill-a")
        await addSkill(cwd, "selected/skill-a/02/SKILL.md", "skill-a")
        await addSkill(cwd, "selected/skill-a/03/SKILL.md", "skill-a")
        await addSkill(cwd, "selected/.hidden/SKILL.md", "hidden")
        await addSkill(cwd, "selected/legacy/skill.md", "legacy")

        const skills = await loadConfiguredSkills(cwd, {skillsPath: "selected"})
        assert.deepEqual(skills.map(skill => skill.name), ["review", "skill-a"])
        assert.deepEqual(selectedVersions(skills.filter(skill => skill.name === "skill-a")), ["03"])
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("empty allowSkills shapes load nothing", async () => {
    const cwd = await createRoot()
    try {
        await addSkill(cwd, "selected/review/SKILL.md", "review")
        const configurations: SkillAllowList[] = [[], {}, [{}]]
        for (const allowSkills of configurations) {
            assert.deepEqual(await loadConfiguredSkills(cwd, {skillsPath: "selected", allowSkills}), [])
        }
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("selectors match directory names rather than frontmatter names", async () => {
    const cwd = await createRoot()
    try {
        await addSkill(cwd, "selected/directory-name/SKILL.md", "frontmatter-name")

        const byDirectory = await loadConfiguredSkills(cwd, {skillsPath: "selected", allowSkills: "directory-name"})
        const byFrontmatter = await loadConfiguredSkills(cwd, {skillsPath: "selected", allowSkills: "frontmatter-name"})
        assert.deepEqual(byDirectory.map(skill => skill.name), ["frontmatter-name"])
        assert.deepEqual(byFrontmatter, [])
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("strings, arrays, objects, and mixed arrays normalize to equivalent selectors", async () => {
    const cwd = await createRoot()
    try {
        await addSkill(cwd, "selected/skill-a/01/SKILL.md", "skill-a")
        await addSkill(cwd, "selected/skill-a/02/SKILL.md", "skill-a")

        const configs: SkillAllowList[] = [
            "skill-a:01",
            ["skill-a:01"],
            {"skill-a": "01"},
            ["unmatched", {"skill-a": "01"}],
        ]
        for (const allowSkills of configs) {
            const skills = await loadConfiguredSkills(cwd, {skillsPath: "selected", allowSkills})
            assert.deepEqual(selectedVersions(skills), ["01"])
        }
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("only * is a wildcard and it can appear anywhere", async () => {
    const cwd = await createRoot()
    try {
        await addSkill(cwd, "selected/skill-?/SKILL.md", "literal-question")
        await addSkill(cwd, "selected/skill-[ab]/SKILL.md", "literal-bracket")
        await addSkill(cwd, "selected/skill-{a,b}/SKILL.md", "literal-brace")
        await addSkill(cwd, "selected/skill-a/SKILL.md", "skill-a")
        await addSkill(cwd, "selected/pre-abc-post/SKILL.md", "middle-star")

        const literalQuestion = await loadConfiguredSkills(cwd, {skillsPath: "selected", allowSkills: "skill-?"})
        const literalBracket = await loadConfiguredSkills(cwd, {skillsPath: "selected", allowSkills: "skill-[ab]"})
        const literalBrace = await loadConfiguredSkills(cwd, {skillsPath: "selected", allowSkills: "skill-{a,b}"})
        const middleStar = await loadConfiguredSkills(cwd, {skillsPath: "selected", allowSkills: "pre-*-post"})
        const allSkillPrefixes = await loadConfiguredSkills(cwd, {skillsPath: "selected", allowSkills: "skill-*"})

        assert.deepEqual(literalQuestion.map(skill => skill.name), ["literal-question"])
        assert.deepEqual(literalBracket.map(skill => skill.name), ["literal-bracket"])
        assert.deepEqual(literalBrace.map(skill => skill.name), ["literal-brace"])
        assert.deepEqual(middleStar.map(skill => skill.name), ["middle-star"])
        assert.deepEqual(
            allSkillPrefixes.map(skill => skill.name).sort(),
            ["literal-brace", "literal-bracket", "literal-question", "skill-a"],
        )
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("latest uses numeric version ordering and explicit versions select older releases", async () => {
    const cwd = await createRoot()
    try {
        for (const version of ["1.2.9", "1.2.10", "1.10", "2"]) {
            await addSkill(cwd, `selected/skill-a/${version}/SKILL.md`, "skill-a")
        }
        await addSkill(cwd, "selected/skill-b/1.2.9/SKILL.md", "skill-b")
        await addSkill(cwd, "selected/skill-b/1.2.10/SKILL.md", "skill-b")
        await addSkill(cwd, "selected/skill-c/01/SKILL.md", "skill-c")
        await addSkill(cwd, "selected/skill-c/1/SKILL.md", "skill-c")

        const latest = await loadConfiguredSkills(cwd, {skillsPath: "selected", allowSkills: "skill-a:latest"})
        const explicit = await loadConfiguredSkills(cwd, {skillsPath: "selected", allowSkills: "skill-a:1.2.9"})
        const omittedVersion = await loadConfiguredSkills(cwd, {skillsPath: "selected", allowSkills: "skill-a"})
        const decimalLatest = await loadConfiguredSkills(cwd, {skillsPath: "selected", allowSkills: "skill-b"})
        const equalVersions = await loadConfiguredSkills(cwd, {skillsPath: "selected", allowSkills: "skill-c"})
        assert.deepEqual(selectedVersions(latest), ["2"])
        assert.deepEqual(selectedVersions(explicit), ["1.2.9"])
        assert.deepEqual(selectedVersions(omittedVersion), ["2"])
        assert.deepEqual(selectedVersions(decimalLatest), ["1.2.10"])
        assert.deepEqual(selectedVersions(equalVersions), ["1"])
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("explicit exact selectors outrank wildcard latest selectors", async () => {
    const cwd = await createRoot()
    try {
        await addSkill(cwd, "selected/skill-a/01/SKILL.md", "skill-a")
        await addSkill(cwd, "selected/skill-a/03/SKILL.md", "skill-a")

        const mixed = await loadConfiguredSkills(cwd, {
            skillsPath: "selected",
            allowSkills: ["skill-*:latest", {"skill-a": "01"}],
        })
        const explicitVersionWins = await loadConfiguredSkills(cwd, {
            skillsPath: "selected",
            allowSkills: ["skill-*:01", {"skill-a": "latest"}],
        })
        const wildcardByItself = await loadConfiguredSkills(cwd, {
            skillsPath: "selected",
            allowSkills: ["skill-*:latest"],
        })
        assert.deepEqual(selectedVersions(mixed), ["01"])
        assert.deepEqual(selectedVersions(explicitVersionWins), ["01"])
        assert.deepEqual(selectedVersions(wildcardByItself), ["03"])
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("equal-priority selectors use configuration order and unmatched entries are ignored", async () => {
    const cwd = await createRoot()
    try {
        await addSkill(cwd, "selected/skill-a/01/SKILL.md", "skill-a")
        await addSkill(cwd, "selected/skill-a/02/SKILL.md", "skill-a")

        const earlier = await loadConfiguredSkills(cwd, {
            skillsPath: "selected",
            allowSkills: ["skill-a:01", "skill-a:02", "missing:01"],
        })
        const nonexistentVersion = await loadConfiguredSkills(cwd, {
            skillsPath: "selected",
            allowSkills: "skill-a:99",
        })
        assert.deepEqual(selectedVersions(earlier), ["01"])
        assert.deepEqual(nonexistentVersion, [])
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("non-wildcard patterns outrank wildcard patterns when versions tie", async () => {
    const cwd = await createRoot()
    try {
        await addSkill(cwd, "selected/stable-old/01/SKILL.md", "stable-old")
        await addSkill(cwd, "selected/stable-old/02/SKILL.md", "stable-new")

        const skills = await loadConfiguredSkills(cwd, {
            skillsPath: "selected",
            allowSkills: ["stable-*:02", "stable-old:01"],
        })
        assert.deepEqual(skills.map(skill => skill.name), ["stable-old"])
        assert.deepEqual(selectedVersions(skills), ["01"])
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("object insertion order breaks otherwise equal selector ties", async () => {
    const cwd = await createRoot()
    try {
        await addSkill(cwd, "selected/bundle/01/SKILL.md", "alias")
        await addSkill(cwd, "selected/bundle/02/SKILL.md", "alias")

        const skills = await loadConfiguredSkills(cwd, {
            skillsPath: "selected",
            allowSkills: {"b*": "01", "bu*": "02"},
        })
        assert.deepEqual(selectedVersions(skills), ["01"])
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("directory patterns filter groups before skill files are parsed", async () => {
    const cwd = await createRoot()
    try {
        for (let index = 0; index < 100; index++) {
            await addSkill(cwd, `selected/other-${index}/SKILL.md`, `other-${index}`)
        }
        await addSkill(cwd, "selected/video-vfs/SKILL.md", "custom-video-name")

        const skills = await loadConfiguredSkills(cwd, {
            skillsPath: "selected",
            allowSkills: "video-*",
        })
        assert.deepEqual(skills.map(skill => skill.name), ["custom-video-name"])
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("version directories must be numeric dotted names with uppercase SKILL.md", async () => {
    const cwd = await createRoot()
    try {
        await addSkill(cwd, "selected/skill-a/1.2/SKILL.md", "skill-a")
        await addSkill(cwd, "selected/skill-a/beta/SKILL.md", "skill-a")
        await addSkill(cwd, "selected/skill-a/2/skill.md", "skill-a")

        const skills = await loadConfiguredSkills(cwd, {skillsPath: "selected"})
        assert.deepEqual(selectedVersions(skills), ["1.2"])
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("unmatched malformed skill directories do not affect selected versions", async () => {
    const cwd = await createRoot()
    try {
        await addSkill(cwd, "selected/skill-a/01/SKILL.md", "skill-a")
        await mkdir(join(cwd, "selected/skill-a/02"), {recursive: true})
        await writeFile(join(cwd, "selected/skill-a/02/SKILL.md"), "---\nname: bad-name\n---\nBad")
        await mkdir(join(cwd, "selected/skill-a/beta"), {recursive: true})
        await writeFile(join(cwd, "selected/skill-a/beta/SKILL.md"), "---\nname: bad-name\n---\nBad")
        await mkdir(join(cwd, "selected/bad"), {recursive: true})
        await writeFile(join(cwd, "selected/bad/SKILL.md"), "---\nname: bad-name\n---\nBad")

        const skills = await loadConfiguredSkills(cwd, {skillsPath: "selected", allowSkills: "skill-a:01"})
        assert.deepEqual(skills.map(skill => skill.name), ["skill-a"])
        assert.deepEqual(selectedVersions(skills), ["01"])
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("malformed selected versions are skipped without blocking other skills", async () => {
    const cwd = await createRoot()
    try {
        await addSkill(cwd, "selected/skill-a/01/SKILL.md", "skill-a")
        await addSkill(cwd, "selected/review/SKILL.md", "review")
        await mkdir(join(cwd, "selected/skill-a/01/support"), {recursive: true})
        await writeFile(join(cwd, "selected/skill-a/01/support/SKILL.md"), "---\nname: bad-nested\n---\nBad")
        await mkdir(join(cwd, "selected/skill-a/02"), {recursive: true})
        await writeFile(join(cwd, "selected/skill-a/02/SKILL.md"), "---\nname: bad-version\n---\nBad")
        await mkdir(join(cwd, "selected/bad"), {recursive: true})
        await writeFile(join(cwd, "selected/bad/SKILL.md"), "---\nname: bad-flat\n---\nBad")

        const explicitValid = await loadConfiguredSkills(cwd, {
            skillsPath: "selected",
            allowSkills: "skill-a:01",
        })
        assert.deepEqual(explicitValid.map(skill => skill.name), ["skill-a"])
        assert.deepEqual(selectedVersions(explicitValid), ["01"])

        const malformedLatest = await loadConfiguredSkills(cwd, {
            skillsPath: "selected",
            allowSkills: "skill-a:latest",
        })
        assert.deepEqual(malformedLatest.map(skill => skill.name), ["skill-a"])
        assert.deepEqual(selectedVersions(malformedLatest), ["01"])

        const malformedSelected = await loadConfiguredSkills(cwd, {
            skillsPath: "selected",
            allowSkills: "skill-a:02",
        })
        assert.deepEqual(malformedSelected, [])

        const defaultSelection = await loadConfiguredSkills(cwd, {skillsPath: "selected"})
        assert.deepEqual(defaultSelection.map(skill => skill.name), ["review", "skill-a"])
        assert.deepEqual(selectedVersions(defaultSelection.filter(skill => skill.name === "skill-a")), ["01"])
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("latest continues to older batches when every newer version is invalid", async () => {
    const cwd = await createRoot()
    try {
        await addSkill(cwd, "selected/skill-a/01/SKILL.md", "skill-a")
        for (const version of ["02", "03", "04", "05"]) {
            await mkdir(join(cwd, `selected/skill-a/${version}`), {recursive: true})
            await writeFile(join(cwd, `selected/skill-a/${version}/SKILL.md`),
                `---\nname: invalid-${version}\n---\nInvalid`)
        }

        const skills = await loadConfiguredSkills(cwd, {
            skillsPath: "selected",
            allowSkills: "skill-a:latest",
        })
        assert.deepEqual(skills.map(skill => skill.name), ["skill-a"])
        assert.deepEqual(selectedVersions(skills), ["01"])
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})

test("versioned skills never fall back to a flat SKILL.md", async () => {
    const cwd = await createRoot()
    try {
        await addSkill(cwd, "selected/skill-a/SKILL.md", "flat-skill-a")
        for (const version of ["01", "02"]) {
            await mkdir(join(cwd, `selected/skill-a/${version}`), {recursive: true})
            await writeFile(join(cwd, `selected/skill-a/${version}/SKILL.md`),
                `---\nname: invalid-${version}\n---\nInvalid`)
        }
        await addSkill(cwd, "selected/skill-b/SKILL.md", "flat-skill-b")
        await addSkill(cwd, "selected/skill-b/01/SKILL.md", "versioned-skill-b")

        const invalidVersions = await loadConfiguredSkills(cwd, {
            skillsPath: "selected",
            allowSkills: "skill-a:latest",
        })
        const validVersion = await loadConfiguredSkills(cwd, {
            skillsPath: "selected",
            allowSkills: "skill-b:latest",
        })
        assert.deepEqual(invalidVersions, [])
        assert.deepEqual(validVersion.map(skill => skill.name), ["versioned-skill-b"])
        assert.deepEqual(selectedVersions(validVersion), ["01"])
    } finally {
        await rm(cwd, {recursive: true, force: true})
    }
})
