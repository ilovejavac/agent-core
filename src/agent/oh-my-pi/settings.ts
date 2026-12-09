import {Settings} from "@oh-my-pi/pi-coding-agent/config/settings"

export function createOhMyPiSettings(): Settings {
    return Settings.isolated({
        "tools.format": "native",
        "compaction.methodOrder": ["remote", "handoff", "shake", "soft"],
        "interruptMode": "wait",
        "steeringMode": "all",
        "followUpMode": "all",
        "async.enabled": false,
        "async.widgets": false,
        "bash.autoBackground.enabled": false,
        "eval.autoBackground.enabled": false,
        "bash.reapBackground": false,
        "todo.reminders": false,
        "todo.midRunNudges": "off",
    })
}
