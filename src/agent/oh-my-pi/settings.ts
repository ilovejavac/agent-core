import {Settings} from "@oh-my-pi/pi-coding-agent/config/settings"

const BASE_SETTINGS = {
    "tools.format": "native",
    "compaction.methodOrder": ["remote", "handoff", "shake", "soft"],
    "interruptMode": "wait",
    "steeringMode": "all",
    "followUpMode": "all",
    "async.widgets": false,
    "todo.reminders": false,
    "todo.midRunNudges": "off",
}

// pi 19.4.10 removed the global async/auto-background switches. Keep subagent
// jobs from being handed to the parent when a run ends, so their results cannot
// arrive as a later turn and wake an idle conversation.
const MODERN_ASYNC_SETTINGS = {
    "task.pendingJobs": "block",
}

// Removed in pi 19.4.10. Keep them only for older 19.4.x installs that still
// expose these keys; newer versions reject unknown settings at construction.
const LEGACY_ASYNC_SETTINGS = {
    "async.enabled": false,
    "bash.autoBackground.enabled": false,
    "eval.autoBackground.enabled": false,
    "bash.reapBackground": false,
}

export function createOhMyPiSettings(): Settings {
    try {
        return Settings.isolated({...BASE_SETTINGS, ...MODERN_ASYNC_SETTINGS})
    } catch (error) {
        if (!isUnknownSetting(error, "task.pendingJobs")) throw error
    }
    try {
        return Settings.isolated({...BASE_SETTINGS, ...LEGACY_ASYNC_SETTINGS})
    } catch (error) {
        if (!isUnknownSetting(error, "async.enabled")) throw error
        return Settings.isolated(BASE_SETTINGS)
    }
}

function isUnknownSetting(error: unknown, key: string): boolean {
    return error instanceof Error && error.message.includes(`Unknown setting "${key}"`)
}
