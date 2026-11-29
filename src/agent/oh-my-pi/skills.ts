import {stat} from "node:fs/promises"
import {resolve} from "node:path"
import {loadSkillsFromDir, type Skill} from "@oh-my-pi/pi-coding-agent/extensibility/skills"

export async function loadConfiguredSkills(cwd: string, skillsPath?: string): Promise<Skill[]> {
    if (!skillsPath) return []

    const dir = resolve(cwd, skillsPath)
    if (!(await stat(dir)).isDirectory()) throw new Error(`Expected a skills directory: ${dir}`)
    const {skills, warnings} = await loadSkillsFromDir({dir, source: "custom:project"})
    if (warnings.length) throw new Error(warnings.map(warning => warning.message).join("\n"))
    return skills
}
