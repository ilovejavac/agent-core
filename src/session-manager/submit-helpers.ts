import {
    SessionLockTimeoutError,
    StaleFencingTokenError,
    SubmissionError,
    isManagedSessionStore,
    type HistoryStore,
    type SessionLock,
    type SessionLockLease,
} from "../agent"
import type {Submission} from "../model.ts"

export async function acquireSubmitLock(
    lock: SessionLock,
    id: string,
    timeoutMs: number,
    configuredTimeoutMs: number,
): Promise<SessionLockLease> {
    const controller = new AbortController()
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const acquirePromise = lock.acquire(id, {timeoutMs, signal: controller.signal})
    // Prevent late unhandled rejection if our guard timeout wins first.
    const safeAcquire = acquirePromise.then(
        lease => {
            if (timedOut) {
                void lease.release().catch(() => undefined)
                throw new SessionLockTimeoutError(id, timeoutMs)
            }
            return lease
        },
        error => {
            throw error
        },
    )
    void safeAcquire.catch(() => undefined)

    const guardPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            timedOut = true
            controller.abort()
            reject(new SessionLockTimeoutError(id, configuredTimeoutMs))
        }, timeoutMs)
    })

    try {
        return await Promise.race([safeAcquire, guardPromise])
    } catch (error) {
        if (error instanceof SessionLockTimeoutError || timedOut) {
            throw new SubmissionError(
                id,
                "lock-timeout",
                `Message was not submitted: timed out acquiring session lock for "${id}"`,
                {cause: error},
            )
        }
        throw new SubmissionError(
            id,
            "lock-error",
            `Message was not submitted: failed to acquire session lock for "${id}"`,
            {cause: error},
        )
    } finally {
        if (timer !== undefined) clearTimeout(timer)
    }
}

export async function enqueueForExistingOwner(
    store: HistoryStore,
    id: string,
    submission: Submission,
    owner: {generation?: string; fencingToken?: number},
): Promise<void> {
    try {
        if (isManagedSessionStore(store)) {
            await store.enqueueForActiveOwner(submission, owner)
        } else {
            await store.submit_pending_messages(submission)
        }
    } catch (error) {
        throw toSubmissionPersistenceError(id, error)
    }
}

export async function enqueueForNewOwner(
    store: HistoryStore,
    id: string,
    submission: Submission,
    generation: string,
    fencingToken: number,
): Promise<void> {
    try {
        if (isManagedSessionStore(store)) {
            await store.fenceSession(id, fencingToken)
            await store.enqueueForNewOwner(submission, {generation, fencingToken})
        } else {
            await store.submit_pending_messages(submission)
        }
    } catch (error) {
        throw toSubmissionPersistenceError(id, error)
    }
}

function toSubmissionPersistenceError(id: string, error: unknown): SubmissionError {
    if (error instanceof StaleFencingTokenError) {
        return new SubmissionError(
            id,
            "stale-fencing-token",
            `Message was not submitted: stale fencing token for session "${id}"`,
            {cause: error},
        )
    }
    return new SubmissionError(
        id,
        "persistence-error",
        `Message was not submitted: durable enqueue failed for session "${id}"`,
        {cause: error},
    )
}
