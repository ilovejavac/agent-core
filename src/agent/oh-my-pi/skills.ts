import {readdir, stat} from "node:fs/promises"
import {homedir} from "node:os"
import {join, resolve} from "node:path"
import type {Skill as CapabilitySkill} from "@oh-my-pi/pi-coding-agent/capability/skill"
import {scanSkillsFromDir} from "@oh-my-pi/pi-coding-agent/discovery/helpers"
import type {Skill} from "@oh-my-pi/pi-coding-agent/extensibility/skills"
import type {SkillAllowEntry, SkillAllowList} from "../../model.ts"

type SkillSetting = {
    skillsPath?: string
    allowSkills?: SkillAllowList
}

type SkillSelector = {
    pattern: string
    version: string
    explicitVersion: boolean
    wildcard: boolean
    index: number
}

type SkillCandidate = {
    group: string
    version?: string
    skill: Skill
}

const VERSION_PATTERN = /^\d+(?:\.\d+)*$/
const SKILL_FILE = "SKILL.md"
const SKILL_SOURCE = "custom:project"
const VERSION_LOAD_BATCH_SIZE = 4

export async function loadConfiguredSkills(cwd: string, setting?: SkillSetting): Promise<Skill[]> {
    if (!setting?.skillsPath) return []

    const skillsDir = resolve(cwd, setting.skillsPath)
    if (!(await stat(skillsDir)).isDirectory()) throw new Error(`Expected a skills directory: ${skillsDir}`)

    const selectors = normalizeAllowSkills(setting.allowSkills)
    if (selectors.length === 0) return []

    const groups = (await readdir(skillsDir, {withFileTypes: true}))
        .filter(entry => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()))
        .map(entry => entry.name)
        .sort(compareStrings)
    const selected: SkillCandidate[] = []
    for (const group of groups) {
        const groupSelectors = selectors.filter(selector => matchesPattern(selector.pattern, group))
        if (groupSelectors.length === 0) continue

        const groupDir = join(skillsDir, group)
        const versionNames = (await readdir(groupDir, {withFileTypes: true}).catch(() => []))
            .filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && VERSION_PATTERN.test(entry.name))
            .map(entry => entry.name)
            .sort((left, right) => compareVersions(right, left) || compareStrings(right, left))

        const loads = new Map<string, Promise<SkillCandidate | undefined>>()
        const loadVersion = (version: string) => loadDirectory(version, join(groupDir, version))
        const loadDirectory = (version: string | undefined, directory: string) => {
            const existing = loads.get(directory)
            if (existing) return existing
            const loading = (async (): Promise<SkillCandidate | undefined> => {
                if (!(await hasSkillFile(directory))) return undefined
                const skill = await loadSkillFromDir(cwd, directory)
                return skill ? {group, version, skill} : undefined
            })()
            loads.set(directory, loading)
            return loading
        }

        const explicitVersions = new Set<string>()
        for (const selector of groupSelectors) {
            if (selector.version === "latest" || !VERSION_PATTERN.test(selector.version)) continue
            const matchingVersion = versionNames
                .filter(version => compareVersions(version, selector.version) === 0)
                .sort((left, right) => compareStrings(right, left))[0]
            if (matchingVersion) explicitVersions.add(matchingVersion)
        }
        await Promise.all([...explicitVersions].map(version => loadVersion(version)))

        if (groupSelectors.some(selector => selector.version === "latest")) {
            for (let start = 0; start < versionNames.length; start += VERSION_LOAD_BATCH_SIZE) {
                const batch = versionNames.slice(start, start + VERSION_LOAD_BATCH_SIZE)
                const loadedBatch = await Promise.all(batch.map(loadVersion))
                if (loadedBatch.some(candidate => candidate !== undefined)) break
            }
        }

        let groupCandidates = (await Promise.all(loads.values()))
            .filter((candidate): candidate is SkillCandidate => candidate !== undefined)
        if (versionNames.length === 0 && groupSelectors.some(selector => selector.version === "latest")) {
            const flat = await loadDirectory(undefined, groupDir)
            if (flat) groupCandidates = [flat]
        }

        const matches: {candidate: SkillCandidate; selector: SkillSelector}[] = []
        for (const selector of groupSelectors) {
            const versionMatches = groupCandidates.filter(candidate => allowsVersion(selector, candidate.version))
            const candidate = highestVersion(versionMatches)
            if (candidate) matches.push({candidate, selector})
        }

        matches.sort((left, right) =>
            Number(right.selector.explicitVersion) - Number(left.selector.explicitVersion) ||
            Number(left.selector.wildcard) - Number(right.selector.wildcard) ||
            left.selector.index - right.selector.index,
        )
        if (matches[0]) selected.push(matches[0].candidate)
    }

    return selected
        .map(candidate => candidate.skill)
        .sort((left, right) => compareSkillOrder(left, right))
}

function normalizeAllowSkills(allowSkills?: SkillAllowList): SkillSelector[] {
    if (allowSkills === undefined) allowSkills = "*"
    const entries: SkillAllowEntry[] = Array.isArray(allowSkills) ? allowSkills : [allowSkills]
    const selectors: SkillSelector[] = []

    for (const entry of entries) {
        if (typeof entry === "string") {
            const separator = entry.lastIndexOf(":")
            const pattern = separator < 0 ? entry : entry.slice(0, separator)
            const version = separator < 0 ? "latest" : entry.slice(separator + 1) || "latest"
            selectors.push(makeSelector(pattern, version, selectors.length))
            continue
        }
        for (const [pattern, configuredVersion] of Object.entries(entry)) {
            selectors.push(makeSelector(pattern, configuredVersion || "latest", selectors.length))
        }
    }

    return selectors
}

function makeSelector(pattern: string, version: string, index: number): SkillSelector {
    return {
        pattern,
        version,
        explicitVersion: version !== "latest",
        wildcard: pattern.includes("*"),
        index,
    }
}

function matchesPattern(pattern: string, value: string): boolean {
    if (!pattern.includes("*")) return pattern === value
    const source = pattern.split("*").map(escapeRegExp).join(".*")
    return new RegExp(`^${source}$`).test(value)
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function highestVersion(candidates: SkillCandidate[]): SkillCandidate | undefined {
    return candidates.sort((left, right) => compareCandidateVersions(left, right)).at(-1)
}

function compareCandidateVersions(left: SkillCandidate, right: SkillCandidate): number {
    if (left.version === undefined) return right.version === undefined ? compareStrings(left.skill.filePath, right.skill.filePath) : -1
    if (right.version === undefined) return 1
    return compareVersions(left.version, right.version) || compareStrings(left.version, right.version)
}

function compareVersions(left: string, right: string): number {
    const leftParts = left.split(".")
    const rightParts = right.split(".")
    for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index++) {
        const leftPart = BigInt(leftParts[index] ?? "0")
        const rightPart = BigInt(rightParts[index] ?? "0")
        if (leftPart !== rightPart) return leftPart < rightPart ? -1 : 1
    }
    return 0
}

function compareSkillOrder(left: Skill, right: Skill): number {
    return compareStrings(left.name.toLowerCase(), right.name.toLowerCase()) ||
        compareStrings(left.name, right.name) || compareStrings(left.filePath, right.filePath)
}

function compareStrings(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0
}

async function hasSkillFile(directory: string): Promise<boolean> {
    const entries = await readdir(directory).catch((): string[] => [])
    return entries.includes(SKILL_FILE)
}

function allowsVersion(selector: SkillSelector, version?: string): boolean {
    return selector.version === "latest" ||
        (version !== undefined && VERSION_PATTERN.test(selector.version) &&
            compareVersions(version, selector.version) === 0)
}

async function loadSkillFromDir(cwd: string, dir: string): Promise<Skill | undefined> {
    const filePath = join(dir, SKILL_FILE)
    const {items} = await scanSkillsFromDir(
        {cwd, home: homedir(), repoRoot: null},
        {
            dir,
            providerId: "custom",
            level: "project",
            requireDescription: true,
            includeSelf: true,
        },
    )
    const skill = items.find(item => item.path === filePath)
    return skill ? toSkill(skill) : undefined
}

function toSkill(skill: CapabilitySkill): Skill {
    return {
        name: skill.name,
        description: typeof skill.frontmatter?.description === "string" ? skill.frontmatter.description : "",
        filePath: skill.path,
        baseDir: skill.path.replace(/[\\/]SKILL\.md$/, ""),
        source: SKILL_SOURCE,
        ...(skill.containRoot !== undefined && {containRoot: skill.containRoot}),
        hide: skill.frontmatter?.hide === true || skill.frontmatter?.disableModelInvocation === true,
        _source: skill._source,
    }
}
