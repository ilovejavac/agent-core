import assert from "node:assert/strict"
import test from "node:test"
import {toOhMyPiSkill} from "../src/agent/oh-my-pi/skill.ts"

test("OMP skill conversion maps metadata without reading the skill path", () => {
    assert.deepEqual(toOhMyPiSkill({
        name: "review",
        description: "Review code",
        path: "/missing/skills/review/SKILL.md",
        content: "---\nname: review\n---\nInstructions",
    }), {
        name: "review",
        description: "Review code",
        filePath: "/missing/skills/review/SKILL.md",
        baseDir: "/missing/skills/review",
        source: "custom:project",
    })
})
