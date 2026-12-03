import {readdir, readFile, stat} from "node:fs/promises"
import {isAbsolute, join} from "node:path"
import type {AgentSkill, SkillAllowEntry, SkillAllowList, SkillCatalog, SkillWarning} from "../model.ts"

export type SkillLoaderOptions = {
    skillsPath: string
    allowSkills?: SkillAllowList
}

export function createSkillIndex(skills: readonly AgentSkill[]): ReadonlyMap<string, AgentSkill> {
    const index = new Map<string, AgentSkill>()
    for (const skill of skills) {
        const key = skillIndexKey(skill.name, skill.path)
        if (!index.has(key)) index.set(key, skill)
    }
    return index
}

export function skillIndexKey(name: string, path: string): string {
    return JSON.stringify([name, path])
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
    skill: AgentSkill
}

const VERSION_PATTERN = /^\d+(?:\.\d+)*$/
const SKILL_FILE = "SKILL.md"
const VERSION_LOAD_BATCH_SIZE = 4

export async function loadSkills({skillsPath, allowSkills}: SkillLoaderOptions): Promise<SkillCatalog> {
    if (!isAbsolute(skillsPath)) throw new Error(`Expected an absolute skills directory: ${skillsPath}`)
    if (!(await stat(skillsPath)).isDirectory()) throw new Error(`Expected a skills directory: ${skillsPath}`)

    const selectors = normalizeAllowSkills(allowSkills)
    const warnings: SkillWarning[] = []
    const groups = (await readdir(skillsPath, {withFileTypes: true}))
        .filter(entry => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()))
        .map(entry => entry.name)
        .sort(compareStrings)
    const selected: SkillCandidate[] = []

    for (const group of groups) {
        const groupSelectors = selectors.filter(selector => matchesPattern(selector.pattern, group))
        if (groupSelectors.length === 0) continue

        const groupDir = join(skillsPath, group)
        let versionEntries
        try {
            versionEntries = await readdir(groupDir, {withFileTypes: true})
        } catch (error) {
            warnings.push({path: groupDir, message: errorMessage(error)})
            continue
        }
        const versionNames = versionEntries
            .filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && VERSION_PATTERN.test(entry.name))
            .map(entry => entry.name)
            .sort((left, right) => compareVersions(right, left) || compareStrings(right, left))

        const loads = new Map<string, Promise<SkillCandidate | undefined>>()
        const loadDirectory = (version: string | undefined, directory: string) => {
            const existing = loads.get(directory)
            if (existing) return existing
            const loading = (async (): Promise<SkillCandidate | undefined> => {
                const skillPath = join(directory, SKILL_FILE)
                let entries
                try {
                    entries = await readdir(directory)
                } catch (error) {
                    warnings.push({path: skillPath, message: errorMessage(error)})
                    return undefined
                }
                if (!entries.includes(SKILL_FILE)) return undefined
                try {
                    const content = await readFile(skillPath, "utf8")
                    const frontmatter = parseSkillFrontmatter(content)
                    if (!frontmatter?.name || !frontmatter.description) {
                        warnings.push({path: skillPath, message: "Skill frontmatter requires a name and description"})
                        return undefined
                    }
                    return {
                        group,
                        version,
                        skill: {
                            name: frontmatter.name,
                            description: frontmatter.description,
                            path: skillPath,
                            content,
                        },
                    }
                } catch (error) {
                    warnings.push({path: skillPath, message: errorMessage(error)})
                    return undefined
                }
            })()
            loads.set(directory, loading)
            return loading
        }
        const loadVersion = (version: string) => loadDirectory(version, join(groupDir, version))

        const explicitVersions = new Set<string>()
        for (const selector of groupSelectors) {
            if (selector.version === "latest" || !VERSION_PATTERN.test(selector.version)) continue
            const matchingVersion = versionNames
                .filter(version => compareVersions(version, selector.version) === 0)
                .sort((left, right) => compareStrings(right, left))[0]
            if (matchingVersion) explicitVersions.add(matchingVersion)
        }
        await Promise.all([...explicitVersions].map(loadVersion))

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

    return {
        skills: selected.map(candidate => candidate.skill)
            .sort((left, right) => compareSkillOrder(left, right)),
        warnings,
    }
}

export function renderSkillPrompt(prompt: string, skills: readonly AgentSkill[]): string {
    const byMention = createSkillIndex(skills)

    const matched = new Map<string, AgentSkill>()
    const mentionPattern = /\[\$([^\]]+)\]\(([^)]+)\)/g
    for (const match of prompt.matchAll(mentionPattern)) {
        const name = match[1]
        const path = match[2]
        if (name === undefined || path === undefined) continue
        const key = skillIndexKey(name, path)
        const skill = byMention.get(key)
        if (skill) matched.set(key, skill)
    }
    if (matched.size === 0) return prompt

    const blocks = [...matched.values()].map((skill, index) =>
        `  <skill index="${index + 1}">\n` +
        `    <name>${skill.name}</name>\n` +
        `    <path>${skill.path}</path>\n` +
        `    <instructions>\n${skill.content}\n    </instructions>\n` +
        "  </skill>",
    )
    return `<skills>\n${blocks.join("\n")}\n</skills>\n\n<user_request>\n${prompt}\n</user_request>`
}

function parseSkillFrontmatter(content: string): {name?: string; description?: string} | undefined {
    const lines = content.split(/\r?\n/)
    if (lines[0]?.trim() !== "---") return undefined
    const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---")
    if (end < 0) return undefined

    const values: {name?: string; description?: string} = {}
    for (let index = 1; index < end; index++) {
        const match = /^(name|description):(?:\s*(.*))?$/.exec(lines[index] ?? "")
        if (!match) continue
        const key = match[1] as "name" | "description"
        const rawValue = match[2] ?? ""
        if (rawValue === "|" || rawValue === ">" || /^[|>][+-]?$/.test(rawValue)) {
            const block: string[] = []
            while (index + 1 < end && /^\s+/.test(lines[index + 1] ?? "")) {
                block.push((lines[++index] ?? "").replace(/^\s+/, ""))
            }
            values[key] = rawValue.startsWith(">") ? block.join(" ").trim() : block.join("\n").trim()
            continue
        }
        values[key] = parseScalar(rawValue)
    }
    return values
}

function parseScalar(value: string): string {
    const trimmed = value.trim()
    if (trimmed.startsWith("\"")) {
        try {
            const parsed: unknown = JSON.parse(trimmed)
            return typeof parsed === "string" ? parsed.trim() : ""
        } catch {
            return ""
        }
    }
    if (trimmed.startsWith("'")) {
        if (!trimmed.endsWith("'") || trimmed.length < 2) return ""
        return trimmed.slice(1, -1).replace(/''/g, "'").trim()
    }
    return trimmed.replace(/\s+#.*$/, "").trim()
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
    return {pattern, version, explicitVersion: version !== "latest", wildcard: pattern.includes("*"), index}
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
    if (left.version === undefined) return right.version === undefined ? compareStrings(left.skill.path, right.skill.path) : -1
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

function compareSkillOrder(left: AgentSkill, right: AgentSkill): number {
    return compareStrings(left.name.toLowerCase(), right.name.toLowerCase()) ||
        compareStrings(left.name, right.name) || compareStrings(left.path, right.path)
}

function compareStrings(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0
}

function allowsVersion(selector: SkillSelector, version?: string): boolean {
    return selector.version === "latest" ||
        (version !== undefined && VERSION_PATTERN.test(selector.version) &&
            compareVersions(version, selector.version) === 0)
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}
