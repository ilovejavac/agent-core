import type {Skill as OhMyPiSkill} from "@oh-my-pi/pi-coding-agent/extensibility/skills"
import {dirname} from "node:path"
import type {AgentSkill} from "../../model.ts"
import {createSkillIndex, skillIndexKey} from "../skills.ts"
import type {PromptTemplate} from "./prompt-template.ts"

export function toOhMyPiSkill(skill: AgentSkill): OhMyPiSkill {
    return {
        name: skill.name,
        description: skill.description,
        filePath: skill.path,
        baseDir: dirname(skill.path),
        source: "custom:project",
    }
}

export function fillSkillPrompt(
    template: PromptTemplate,
    prompt: string,
    skills: readonly AgentSkill[],
): void {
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
    if (matched.size === 0) return

    const blocks = [...matched.values()].map((skill, index) =>
        `## ${index + 1}. ${skill.name}\n\n` +
        `- Path: \`${skill.path}\`\n\n` +
        skill.content,
    )
    template.addSection("Skills", blocks.join("\n\n---\n\n"))
}
