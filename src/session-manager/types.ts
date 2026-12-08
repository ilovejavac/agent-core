import type {AgentCore, TitleGenerator} from "../agent/core.ts"
import {attachmentRequest, REQUEST_HEADER} from "../agent/oh-my-pi/attachment-template.ts"
import type {
    PendingMessage,
    SessionCloseRequest,
    SessionLock,
    SessionLockLease,
} from "../agent"
import type {AgentEventDelivery} from "../event.ts"
import type {AgentOptions, AgentSkill, TurnCredentials, UserOperation} from "../model.ts"

export type {TitleGenerator}

export const CLOSE_REPLY_PREFIX = "@agent-core/close/"
export const REMOTE_CLOSE_TIMEOUT_MS = 30_000
export const OWNER_CHECK_INTERVAL_MS = 500
export const MAX_TITLE_INPUT_CHARS = 2_000

export const nowMs = (): number => typeof Temporal !== "undefined"
    ? Temporal.Now.instant().epochMilliseconds
    : Date.now()

export type CoreAgentFactory = (
    id: string,
    options: AgentOptions,
    skills: readonly AgentSkill[],
    credentials: TurnCredentials,
) => Promise<AgentCore>

export type SessionManagerOptions = {
    /** Per-session lock serializing submission with final recall and shutdown. */
    lock?: SessionLock
    /** Maximum wait time in milliseconds for acquiring the session lock during submit() (default: 5000). */
    lockTimeoutMs?: number
    /** Optional lightweight title generator invoked in the background when SubmitRequest.title is true. */
    titleGenerator?: TitleGenerator
}

function truncateCodePoints(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text
    return Array.from(text).slice(0, maxChars).join("")
}

export function extractTitleInput(operation: UserOperation): string | undefined {
    if (operation.kind !== "user-input") return undefined

    const requestStart = `${REQUEST_HEADER}\n`
    const request = attachmentRequest(operation.prompt) ?? (operation.prompt.startsWith(requestStart)
        ? operation.prompt.slice(requestStart.length)
        : operation.prompt)
    const trimmedPrompt = request.trim()
    if (trimmedPrompt.length > 0) {
        return truncateCodePoints(trimmedPrompt, MAX_TITLE_INPUT_CHARS)
    }

    const fallbackLines: string[] = []
    const attachments = [...operation.attachments].sort((left, right) => left.index - right.index)
    for (const attachment of attachments) {
        const label = attachment.detail.trim() || attachment.name.trim() || attachment.path.trim() || attachment.mime.trim()
        if (label) fallbackLines.push(`附件: ${label}`)
    }
    for (const mention of operation.mentions) {
        const label = mention.name.trim() || mention.path.trim()
        if (label) fallbackLines.push(`提及: ${label}`)
    }
    if (fallbackLines.length === 0) return undefined
    return truncateCodePoints(fallbackLines.join("\n"), MAX_TITLE_INPUT_CHARS)
}

export type SessionState = {
    ownerId: string
    fencingToken: number
    closing: boolean
    stopping: boolean
    released: boolean
    staleFenced: boolean
    options: AgentOptions
    pendingWait?: AbortController
    agent?: AgentCore
    interrupting?: Promise<void>
    shutdownLock?: SessionLockLease
    closeRequests: SessionCloseRequest[]
    listenerFlushes: Promise<void>[]
}

export type ManagedSession = {
    state: SessionState
    ready: Promise<AgentCore>
    /** Resolves once agent disposal, final history writes, owner release, and shutdown lock release are complete. */
    released: Promise<void>
    done: Promise<void>
}

export type SessionListener = {
    push(event: AgentEventDelivery): void
    flush(): Promise<void> | undefined
}

export function validateSessionId(id: string): void {
    if (id.startsWith(CLOSE_REPLY_PREFIX)) {
        throw new Error(`Reserved session id: ${id}`)
    }
}

export function isMatchingCloseRequest(
    message: PendingMessage,
    ownerId: string,
    currentNowMs: number,
): message is SessionCloseRequest {
    return "kind" in message &&
        message.kind === "session-close" &&
        message.expiresAt > currentNowMs &&
        (message.ownerId === undefined || message.ownerId === ownerId)
}

export function beginClose(state: SessionState): void {
    state.closing = true
    state.pendingWait?.abort()
    const agent = state.agent
    if (agent && !state.interrupting) {
        state.interrupting = Promise.resolve()
            .then(() => agent.handleInput({kind: "user-interrupt"}, state.options))
            .catch(error => console.error("中断会话失败", error))
    }
}

export async function waitForPromiseWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
    if (timeoutMs <= 0) return false
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        return await Promise.race([
            promise.then(() => true, () => true),
            new Promise<boolean>(resolve => {
                timer = setTimeout(() => resolve(false), timeoutMs)
            }),
        ])
    } finally {
        if (timer !== undefined) clearTimeout(timer)
    }
}
