import type {PersistenceVersion} from "./types.ts"

export class PersistenceConflictError extends Error {
    override readonly name = "PersistenceConflictError"
    readonly key: string
    readonly expectedVersion: PersistenceVersion | null
    readonly actualVersion: PersistenceVersion | undefined

    constructor(
        key: string,
        expectedVersion: PersistenceVersion | null,
        actualVersion: PersistenceVersion | undefined,
    ) {
        super(
            `Persistence CAS conflict for key "${key}": expected ${expectedVersion === null ? "<absent>" : expectedVersion}, actual ${actualVersion ?? "<absent>"}`,
        )
        this.key = key
        this.expectedVersion = expectedVersion
        this.actualVersion = actualVersion
    }
}

export class StaleFencingTokenError extends Error {
    override readonly name = "StaleFencingTokenError"
    readonly key: string
    readonly fencingToken: number
    readonly currentFencingToken: number

    constructor(
        key: string,
        fencingToken: number,
        currentFencingToken: number,
    ) {
        super(
            `Stale fencing token ${fencingToken} for key "${key}" (current high-water token: ${currentFencingToken})`,
        )
        this.key = key
        this.fencingToken = fencingToken
        this.currentFencingToken = currentFencingToken
    }
}

export class SessionLockTimeoutError extends Error {
    override readonly name = "SessionLockTimeoutError"
    readonly sessionId: string
    readonly timeoutMs: number | undefined

    constructor(
        sessionId: string,
        timeoutMs?: number,
        message?: string,
    ) {
        super(
            message ?? (
                timeoutMs === undefined
                    ? `Cancelled waiting for session lock "${sessionId}"`
                    : `Timed out after ${timeoutMs}ms waiting for session lock "${sessionId}"`
            ),
        )
        this.sessionId = sessionId
        this.timeoutMs = timeoutMs
    }
}

export type SubmissionFailureReason =
    | "lock-timeout"
    | "lock-error"
    | "persistence-error"
    | "stale-fencing-token"

export class SubmissionError extends Error {
    override readonly name = "SubmissionError"
    readonly submitted = false
    readonly sessionId: string
    readonly reason: SubmissionFailureReason

    constructor(
        sessionId: string,
        reason: SubmissionFailureReason,
        message: string,
        options?: {cause?: unknown},
    ) {
        super(message, options)
        this.sessionId = sessionId
        this.reason = reason
    }
}
