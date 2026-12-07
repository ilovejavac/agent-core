import type {AgentLife, Submission} from "../../model.ts"
import type {AgentEvent} from "../../event.ts"

export const DEFAULT_LOCK_TIMEOUT_MS = 5_000
export const DEFAULT_LIFE_TTL_MS = 45_000

export type SessionCloseRequest = {
    kind: "session-close"
    session: string
    replyTo: string
    expiresAt: number
    ownerId?: string
}

export type SessionCloseResult = {
    kind: "session-close-result"
    session: string
    expiresAt: number
    error?: string
}

export type PendingMessage = Submission | SessionCloseRequest | SessionCloseResult

export type PersistenceVersion = string

export type PersistenceEntry = {
    /** Raw UTF-8 payload stored under the key. */
    value: string
    /** Opaque version token identifying this exact state for CAS writes. */
    version: PersistenceVersion
    /** Highest fencing token observed for this key or fence scope, if any. */
    fencingToken?: number
}

export type PersistenceWriteOptions = {
    /**
     * Optional version-based compare-and-swap precondition:
     * - `undefined`: unconditional write (no version check)
     * - `null`: succeed only if the key does not currently exist
     * - `string`: succeed only if the key exists with this exact version
     */
    expectedVersion?: PersistenceVersion | null
    /**
     * Optional monotonic fencing token from `SessionLock`.
     * Rejects with `StaleFencingTokenError` when lower than the highest accepted token.
     */
    fencingToken?: number
    /**
     * Optional logical fence scope shared across keys within the same persistence instance.
     * Defaults to `key` when omitted.
     */
    fenceKey?: string
}

export type PersistenceAppendOptions = {
    /**
     * Optional monotonic fencing token from `SessionLock`.
     * Rejects with `StaleFencingTokenError` when lower than the highest accepted token.
     */
    fencingToken?: number
    /**
     * Optional logical fence scope shared across keys within the same persistence instance.
     * Defaults to `key` when omitted.
     */
    fenceKey?: string
}

export type PersistenceWriteResult = {
    /** New version token after the write or append became durable. */
    version: PersistenceVersion
}

export interface Persistence {
    /** Read the current value and version for `key` immediately, or `undefined` if absent. */
    read(key: string): Promise<PersistenceEntry | undefined>

    /**
     * Event-driven blocking read: if the current version of `key` differs from `afterVersion`
     * (`null` meaning the key was previously absent), return the latest entry immediately
     * (or `undefined` if the key is now absent). Otherwise suspend without polling until
     * a mutation changes `key`'s version or `signal` aborts (returning `undefined` on abort).
     */
    waitAndRead(
        key: string,
        afterVersion: PersistenceVersion | null,
        signal: AbortSignal,
    ): Promise<PersistenceEntry | undefined>

    /**
     * Atomically and durably write `value` to `key`.
     * Rejects with `PersistenceConflictError` on version mismatch and
     * `StaleFencingTokenError` when `fencingToken` is stale.
     */
    write(key: string, value: string, options?: PersistenceWriteOptions): Promise<PersistenceWriteResult>

    /**
     * Atomically and durably append `chunk` to `key` (creating it if absent).
     * Rejects with `StaleFencingTokenError` when `fencingToken` is stale.
     */
    append(key: string, chunk: string, options?: PersistenceAppendOptions): Promise<PersistenceWriteResult>

    /**
     * Optional explicit fencing barrier: durably advance the high-water fencing token
     * for `key` (or `fenceKey`) without altering stored data, rejecting if stale.
     */
    fence?(key: string, fencingToken: number, options?: {fenceKey?: string}): Promise<void>
}

export type PersistenceConfig =
    | Persistence
    | {
        history?: Persistence
        pending?: Persistence
        life?: Persistence
    }

export type SessionLockAcquireOptions = {
    /** Maximum time to wait for the lock in milliseconds. */
    timeoutMs?: number
    /** Optional abort signal cancelling the lock wait. */
    signal?: AbortSignal
}

export interface SessionLockLease {
    readonly sessionId: string
    /** Strictly monotonically increasing positive integer fencing token. */
    readonly fencingToken: number
    /** Idempotently release the held lock. */
    release(): Promise<void>
}

export interface SessionLock {
    /**
     * Acquire per-session exclusive access.
     * Rejects with `SessionLockTimeoutError` if the lock cannot be acquired within `timeoutMs`
     * (or on abort) and must never grant the lock to a timed-out caller later.
     */
    acquire(sessionId: string, options?: SessionLockAcquireOptions): Promise<SessionLockLease>
}

export interface HistoryStore {
    /** Load stored events for this session in append order. */
    load_history_from_store(id: string): Promise<Array<AgentEvent>>

    append_history_to_store(id: string, event: AgentEvent): Promise<void>

    /** Take the currently queued batch without waiting for new messages. */
    recall_pending_messages(id: string): Promise<PendingMessage[]>

    /**
     * Wait until messages are available and take a batch. On cancellation, return
     * an empty batch if nothing was taken, or return the batch already taken.
     */
    wait_and_recall_pending_messages(id: string, signal: AbortSignal): Promise<PendingMessage[]>

    submit_pending_messages(message: PendingMessage): Promise<void>
}

export type OwnerContext = {
    generation: string
    fencingToken: number
}

export type FinalPendingInspection = {
    submissions: Submission[]
    closeRequests: SessionCloseRequest[]
}

/**
 * Internal persistence-backed store capabilities consumed by `SessionManager`.
 * Business queue/history semantics live here rather than inside storage adapters.
 */
export interface ManagedSessionStore extends HistoryStore {
    appendHistoryFenced(id: string, event: AgentEvent, fencingToken: number): Promise<void>
    fenceSession(id: string, fencingToken: number): Promise<void>
    enqueueForNewOwner(submission: Submission, owner: OwnerContext): Promise<void>
    enqueueForActiveOwner(
        submission: Submission,
        owner: {generation?: string; fencingToken?: number},
    ): Promise<void>
    enqueueControl(message: SessionCloseRequest | SessionCloseResult): Promise<void>
    peekPending(id: string, activeGeneration?: string | null): Promise<Submission[]>
    recallForOwner(id: string, owner: OwnerContext): Promise<PendingMessage[]>
    waitAndRecallForOwner(id: string, signal: AbortSignal, owner: OwnerContext): Promise<PendingMessage[]>
    inspectFinalPending(
        id: string,
        owner: OwnerContext,
        deferred: readonly PendingMessage[],
        closing: boolean,
        nowMs: number,
    ): Promise<FinalPendingInspection>
}

export interface ManagedAgentLife extends AgentLife {
    report(id: string, ownerId: string, fencingToken?: number): Promise<void>
    /**
     * Renew liveness ONLY if `id` is still actively owned by `ownerId`
     * (and not superseded by a higher fencing token). Returns `false` if ownership was lost.
     */
    renew(id: string, ownerId: string, fencingToken?: number): Promise<boolean>
}

const PERSISTENCE_REQUIRED_METHODS = ["read", "waitAndRead", "write", "append"] as const
const SPLIT_PERSISTENCE_KEYS = new Set<PropertyKey>(["history", "pending", "life"])

export function isPersistence(value: unknown): value is Persistence {
    return typeof value === "object" &&
        value !== null &&
        typeof (value as Partial<Persistence>).read === "function" &&
        typeof (value as Partial<Persistence>).waitAndRead === "function" &&
        typeof (value as Partial<Persistence>).write === "function" &&
        typeof (value as Partial<Persistence>).append === "function"
}

export function assertPersistence(value: unknown, label = "Persistence"): asserts value is Persistence {
    if (typeof value !== "object" || value === null) {
        throw new TypeError(`Invalid ${label} adapter: expected an object`)
    }
    for (const method of PERSISTENCE_REQUIRED_METHODS) {
        if (typeof (value as Record<string, unknown>)[method] !== "function") {
            throw new TypeError(`Invalid ${label} adapter: missing required method "${method}()"`)
        }
    }
}

export function isSplitPersistenceConfig(
    value: unknown,
): value is {history?: Persistence; pending?: Persistence; life?: Persistence} {
    if (typeof value !== "object" || value === null) return false
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return false
    for (const method of PERSISTENCE_REQUIRED_METHODS) {
        if (typeof (value as Record<string, unknown>)[method] === "function") {
            return false
        }
    }
    if (typeof (value as Record<string, unknown>).fence === "function") {
        return false
    }
    return Reflect.ownKeys(value).every(key => SPLIT_PERSISTENCE_KEYS.has(key))
}

export function isManagedSessionStore(store: HistoryStore): store is ManagedSessionStore {
    return typeof (store as Partial<ManagedSessionStore>).enqueueForNewOwner === "function"
}

export function isManagedAgentLife(life: AgentLife): life is ManagedAgentLife {
    return typeof (life as Partial<ManagedAgentLife>).renew === "function"
}
