import {SessionManager} from "@oh-my-pi/pi-coding-agent/session/session-manager"
import type {AgentEvent} from "../../model.ts"
import {restoreHistory} from "./history.ts"

export function createOhMyPiSessionManager(cwd: string, history: readonly AgentEvent[]): SessionManager {
    const sessionManager = SessionManager.inMemory(cwd)
    restoreHistory(sessionManager, history)
    return sessionManager
}
