import type {Skill as OhMyPiSkill} from "@oh-my-pi/pi-coding-agent/extensibility/skills"
import {dirname} from "node:path"
import type {AgentSkill} from "../../model.ts"

export function toOhMyPiSkill(skill: AgentSkill): OhMyPiSkill {
    return {
        name: skill.name,
        description: skill.description,
        filePath: skill.path,
        baseDir: dirname(skill.path),
        source: "custom:project",
    }
}
