import {randomUUID} from "node:crypto"
import {
    isManagedSessionStore,
    type HistoryStore,
    type PendingMessage,
    type SessionCloseRequest,
} from "../agent"
import type {AgentLife} from "../model.ts"
import {
    CLOSE_REPLY_PREFIX,
    OWNER_CHECK_INTERVAL_MS,
    REMOTE_CLOSE_TIMEOUT_MS,
    nowMs,
} from "./types.ts"

function readCloseResult(batch: PendingMessage[]): boolean {
    for (const message of batch) {
        if (!("kind" in message) || message.kind !== "session-close-result") continue
        if (message.error !== undefined) throw new Error(message.error)
        return true
    }
    return false
}

export async function closeRemoteSession(
    store: HistoryStore,
    life: AgentLife,
    id: string,
    owner: string | true,
): Promise<void> {
    const replyTo = `${CLOSE_REPLY_PREFIX}${randomUUID()}`
    const expiresAt = nowMs() + REMOTE_CLOSE_TIMEOUT_MS
    const ownerId = typeof owner === "string" ? owner : undefined
    const deadlineController = new AbortController()
    const deadlineTimer = setTimeout(() => deadlineController.abort(), REMOTE_CLOSE_TIMEOUT_MS)
    const signal = deadlineController.signal

    try {
        const closeRequest: SessionCloseRequest = {
            kind: "session-close",
            session: id,
            replyTo,
            expiresAt,
            ownerId,
        }
        if (isManagedSessionStore(store)) {
            await store.enqueueControl(closeRequest)
        } else {
            await store.submit_pending_messages(closeRequest)
        }

        while (!signal.aborted) {
            let pollTimer: ReturnType<typeof setTimeout> | undefined
            const pollController = new AbortController()
            if (ownerId !== undefined) {
                pollTimer = setTimeout(() => pollController.abort(), OWNER_CHECK_INTERVAL_MS)
            }
            const wait = ownerId === undefined ? signal : AbortSignal.any([signal, pollController.signal])
            let batch: PendingMessage[]
            try {
                batch = await store.wait_and_recall_pending_messages(replyTo, wait)
            } finally {
                if (pollTimer !== undefined) clearTimeout(pollTimer)
            }
            if (readCloseResult(batch)) return
            if (ownerId !== undefined && await life.alive(id) !== ownerId) {
                readCloseResult(await store.recall_pending_messages(replyTo))
                return
            }
        }

        throw new Error(`Timed out waiting for session ${id} to close`)
    } finally {
        clearTimeout(deadlineTimer)
    }
}

export async function replyToCloseRequests(
    store: HistoryStore,
    requests: SessionCloseRequest[],
    error?: string,
): Promise<void> {
    await Promise.all(requests.map(async ({replyTo, expiresAt}) => {
        if (expiresAt <= nowMs()) return
        const result = {
            kind: "session-close-result" as const,
            session: replyTo,
            expiresAt,
            error,
        }
        if (isManagedSessionStore(store)) {
            await store.enqueueControl(result)
        } else {
            await store.submit_pending_messages(result)
        }
    }))
}
