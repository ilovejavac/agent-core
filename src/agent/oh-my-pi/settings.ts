import {Settings} from "@oh-my-pi/pi-coding-agent/config/settings"

export function createOhMyPiSettings(): Settings {
    return Settings.isolated({
        "compaction.methodOrder": ["remote", "handoff", "shake", "soft"],
    })
}
