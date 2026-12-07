import type {Submission} from "../../model.ts"
import {PersistenceConflictError, StaleFencingTokenError} from "./errors.ts"
import {applyFence, pendingStorageKey, repairIncompleteTail, sessionFenceKey} from "./keys.ts"
import {
    assertPersistence,
    type FinalPendingInspection,
    type HistoryStore,
    type OwnerContext,
    type PendingMessage,
    type Persistence,
    type PersistenceEntry,
    type PersistenceVersion,
    type SessionCloseRequest,
    type SessionCloseResult,
} from "./types.ts"

const DEFAULT_WAIT_RECHECK_MS = 5_000

function waitWithAbortGuard<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
    if (signal.aborted) {
        void promise.catch(() => undefined)
        return Promise.resolve(undefined)
    }
    return new Promise<T | undefined>((resolve, reject) => {
        let settled = false
        const onAbort = () => {
            if (settled) return
            settled = true
            resolve(undefined)
        }
        signal.addEventListener("abort", onAbort, {once: true})
        promise.then(
            value => {
                if (settled) return
                settled = true
                signal.removeEventListener("abort", onAbort)
                resolve(value)
            },
            error => {
                signal.removeEventListener("abort", onAbort)
                if (settled) return
                settled = true
                reject(error)
            },
        )
    })
}

type StoredPendingHeader = {
    kind: "session-owner"
    generation: string
    fencingToken?: number
}

type StoredPendingRecord = {
    generation?: string
    message: PendingMessage
}

type ParsedPendingState = {
    header?: StoredPendingHeader
    records: StoredPendingRecord[]
    hasIncompleteTail: boolean
}

function parsePendingLines(raw: string): ParsedPendingState {
    if (raw.length === 0) {
        return {records: [], hasIncompleteTail: false}
    }
    const lastNewline = raw.lastIndexOf("\n")
    const hasIncompleteTail = lastNewline !== raw.length - 1
    const completePrefix = lastNewline === -1 ? "" : raw.slice(0, lastNewline + 1)

    let header: StoredPendingHeader | undefined
    const records: StoredPendingRecord[] = []

    for (const line of completePrefix.split("\n")) {
        if (line.length === 0) continue
        const parsed = JSON.parse(line) as StoredPendingHeader | StoredPendingRecord
        if ("kind" in parsed && parsed.kind === "session-owner") {
            header = parsed
        } else if ("message" in parsed) {
            records.push(parsed)
        }
    }

    return {header, records, hasIncompleteTail}
}

export function createPendingStoreFromPersistence(
    persistence: Persistence,
    options?: {recheckIntervalMs?: number},
): Pick<
    HistoryStore,
    | "submit_pending_messages"
    | "recall_pending_messages"
    | "wait_and_recall_pending_messages"
> & {
    fencePending(id: string, fencingToken: number): Promise<void>
    enqueueForNewOwner(submission: Submission, owner: OwnerContext): Promise<void>
    enqueueForActiveOwner(
        submission: Submission,
        owner: {generation?: string; fencingToken?: number},
    ): Promise<void>
    enqueueControl(message: SessionCloseRequest | SessionCloseResult): Promise<void>
    peekPending(id: string, activeGeneration?: string | null): Promise<Submission[]>
    recallForOwner(id: string, owner?: OwnerContext): Promise<PendingMessage[]>
    waitAndRecallForOwner(id: string, signal: AbortSignal, owner?: OwnerContext): Promise<PendingMessage[]>
    inspectFinalPending(
        id: string,
        owner: OwnerContext,
        deferred: readonly PendingMessage[],
        closing: boolean,
        nowMs: number,
    ): Promise<FinalPendingInspection>
} {
    assertPersistence(persistence, "pending Persistence")
    const recheckIntervalMs = options?.recheckIntervalMs ?? DEFAULT_WAIT_RECHECK_MS
    if (!Number.isFinite(recheckIntervalMs) || recheckIntervalMs <= 0) {
        throw new RangeError(`Invalid pending wait recheckIntervalMs: ${recheckIntervalMs}`)
    }
    const cleanKeys = new Set<string>()

    async function drainMatching(
        id: string,
        owner?: OwnerContext,
        signal?: AbortSignal,
    ): Promise<PendingMessage[]> {
        if (signal?.aborted) return []
        const key = pendingStorageKey(id)
        const fenceKey = sessionFenceKey(id)
        let afterVersion: PersistenceVersion | null | undefined = undefined

        while (true) {
            if (signal?.aborted) return []

            let entry: PersistenceEntry | undefined
            if (afterVersion === undefined) {
                entry = await persistence.read(key)
            } else {
                let watchdogTimedOut = false
                const watchdog = new AbortController()
                let watchdogTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
                    watchdogTimedOut = true
                    watchdog.abort()
                }, recheckIntervalMs)
                watchdogTimer.unref?.()

                const waitSignal = AbortSignal.any([signal!, watchdog.signal])
                try {
                    entry = await waitWithAbortGuard(
                        persistence.waitAndRead(key, afterVersion, waitSignal),
                        waitSignal,
                    )
                } finally {
                    if (watchdogTimer !== undefined) {
                        clearTimeout(watchdogTimer)
                        watchdogTimer = undefined
                    }
                }

                if (signal?.aborted) return []
                if (watchdogTimedOut) {
                    afterVersion = undefined
                    continue
                }
            }

            if (signal?.aborted) return []

            if (owner !== undefined && entry?.fencingToken !== undefined && owner.fencingToken < entry.fencingToken) {
                throw new StaleFencingTokenError(key, owner.fencingToken, entry.fencingToken)
            }

            if (afterVersion !== undefined) {
                const currentVersion = entry ? entry.version : null
                if (currentVersion === afterVersion) {
                    throw new Error(
                        `Persistence.waitAndRead("${key}") returned unchanged version ${String(afterVersion)} without aborting`,
                    )
                }
            }

            if (!entry || entry.value.length === 0) {
                if (!signal) return []
                afterVersion = entry ? entry.version : null
                continue
            }

            const parsed = parsePendingLines(entry.value)
            if (parsed.records.length === 0 && !parsed.hasIncompleteTail) {
                if (!signal) return []
                afterVersion = entry.version
                continue
            }

            const matching: PendingMessage[] = []
            for (const record of parsed.records) {
                if (owner !== undefined && record.generation !== undefined && record.generation !== owner.generation) {
                    continue
                }
                matching.push(record.message)
            }

            const preservedHeader: StoredPendingHeader | undefined = owner !== undefined
                ? {kind: "session-owner", generation: owner.generation, fencingToken: owner.fencingToken}
                : parsed.header
            const nextValue = preservedHeader ? `${JSON.stringify(preservedHeader)}\n` : ""

            try {
                const writeResult = await persistence.write(key, nextValue, {
                    expectedVersion: entry.version,
                    fencingToken: owner?.fencingToken,
                    fenceKey: owner !== undefined ? fenceKey : undefined,
                })
                if (matching.length > 0 || !signal) {
                    return matching
                }
                afterVersion = writeResult.version
            } catch (error) {
                if (error instanceof PersistenceConflictError) {
                    afterVersion = undefined
                    continue
                }
                throw error
            }
        }
    }

    return {
        async fencePending(id: string, fencingToken: number): Promise<void> {
            const key = pendingStorageKey(id)
            const fenceKey = sessionFenceKey(id)
            await applyFence(persistence, key, fenceKey, fencingToken)
        },

        async enqueueForNewOwner(submission: Submission, owner: OwnerContext): Promise<void> {
            const id = submission.session
            const key = pendingStorageKey(id)
            const fenceKey = sessionFenceKey(id)
            const header: StoredPendingHeader = {
                kind: "session-owner",
                generation: owner.generation,
                fencingToken: owner.fencingToken,
            }
            const record: StoredPendingRecord = {
                generation: owner.generation,
                message: submission,
            }
            const payload = `${JSON.stringify(header)}\n${JSON.stringify(record)}\n`

            while (true) {
                const existing = await persistence.read(key)
                try {
                    await persistence.write(key, payload, {
                        expectedVersion: existing ? existing.version : null,
                        fencingToken: owner.fencingToken,
                        fenceKey,
                    })
                    cleanKeys.add(key)
                    return
                } catch (error) {
                    if (error instanceof PersistenceConflictError) continue
                    throw error
                }
            }
        },

        async enqueueForActiveOwner(
            submission: Submission,
            owner: {generation?: string; fencingToken?: number},
        ): Promise<void> {
            const id = submission.session
            const key = pendingStorageKey(id)
            const fenceKey = sessionFenceKey(id)

            let generation = owner.generation
            let fencingToken = owner.fencingToken

            if (generation === undefined || fencingToken === undefined || !cleanKeys.has(key)) {
                const existing = await persistence.read(key)
                const parsed = existing ? parsePendingLines(existing.value) : undefined
                const headerMatches = parsed?.header !== undefined && (
                    owner.generation === undefined || parsed.header.generation === owner.generation
                )
                generation ??= parsed?.header?.generation
                fencingToken ??= (headerMatches ? parsed?.header?.fencingToken : undefined)
                    ?? existing?.fencingToken

                if (parsed?.hasIncompleteTail) {
                    await repairIncompleteTail(persistence, key, {fencingToken, fenceKey})
                }
                cleanKeys.add(key)
            }

            const record: StoredPendingRecord = {
                generation,
                message: submission,
            }
            await persistence.append(key, `${JSON.stringify(record)}\n`, {
                fencingToken,
                fenceKey,
            })
        },

        async enqueueControl(message: SessionCloseRequest | SessionCloseResult): Promise<void> {
            const id = message.session
            const key = pendingStorageKey(id)
            const record: StoredPendingRecord = {
                generation: message.kind === "session-close" ? message.ownerId : undefined,
                message,
            }
            await persistence.append(key, `${JSON.stringify(record)}\n`)
        },

        async peekPending(id: string, activeGeneration?: string | null): Promise<Submission[]> {
            const key = pendingStorageKey(id)
            const entry = await persistence.read(key)
            if (!entry || entry.value.length === 0) return []
            const parsed = parsePendingLines(entry.value)
            const expectedGeneration = activeGeneration === undefined
                ? parsed.header?.generation
                : activeGeneration

            const submissions: Submission[] = []
            for (const record of parsed.records) {
                if ("kind" in record.message) continue
                if (expectedGeneration === null) {
                    if (record.generation !== undefined) continue
                } else if (
                    expectedGeneration !== undefined &&
                    record.generation !== undefined &&
                    record.generation !== expectedGeneration
                ) {
                    continue
                }
                submissions.push(record.message)
            }
            return submissions
        },

        async submit_pending_messages(message: PendingMessage): Promise<void> {
            const id = message.session
            const key = pendingStorageKey(id)
            const record: StoredPendingRecord = {message}
            await persistence.append(key, `${JSON.stringify(record)}\n`)
        },

        async recall_pending_messages(id: string): Promise<PendingMessage[]> {
            return drainMatching(id, undefined)
        },

        async wait_and_recall_pending_messages(id: string, signal: AbortSignal): Promise<PendingMessage[]> {
            return drainMatching(id, undefined, signal)
        },

        async recallForOwner(id: string, owner?: OwnerContext): Promise<PendingMessage[]> {
            return drainMatching(id, owner)
        },

        async waitAndRecallForOwner(id: string, signal: AbortSignal, owner?: OwnerContext): Promise<PendingMessage[]> {
            return drainMatching(id, owner, signal)
        },

        async inspectFinalPending(
            id: string,
            owner: OwnerContext,
            deferred: readonly PendingMessage[],
            closing: boolean,
            currentNowMs: number,
        ): Promise<FinalPendingInspection> {
            const key = pendingStorageKey(id)
            const fenceKey = sessionFenceKey(id)

            while (true) {
                const entry = await persistence.read(key)
                const parsed = entry ? parsePendingLines(entry.value) : {records: [], hasIncompleteTail: false}

                const combined: PendingMessage[] = [...deferred]
                for (const record of parsed.records) {
                    if (record.generation !== undefined && record.generation !== owner.generation) {
                        continue
                    }
                    combined.push(record.message)
                }

                const submissions: Submission[] = []
                const closeRequests: SessionCloseRequest[] = []
                let isClosing = closing

                for (const message of combined) {
                    if ("kind" in message) {
                        if (
                            message.kind === "session-close" &&
                            message.expiresAt > currentNowMs &&
                            (message.ownerId === undefined || message.ownerId === owner.generation)
                        ) {
                            closeRequests.push(message)
                            isClosing = true
                        }
                        continue
                    }
                    submissions.push(message)
                }

                const keepSubmissions = !isClosing && submissions.length > 0
                let nextValue = ""
                if (keepSubmissions) {
                    const header: StoredPendingHeader = {
                        kind: "session-owner",
                        generation: owner.generation,
                        fencingToken: owner.fencingToken,
                    }
                    const lines = [
                        JSON.stringify(header),
                        ...submissions.map(message => JSON.stringify({generation: owner.generation, message} satisfies StoredPendingRecord)),
                    ]
                    nextValue = `${lines.join("\n")}\n`
                }

                const needsWrite = entry !== undefined || nextValue.length > 0
                if (!needsWrite) {
                    await applyFence(persistence, key, fenceKey, owner.fencingToken)
                    return {submissions: [], closeRequests}
                }

                try {
                    await persistence.write(key, nextValue, {
                        expectedVersion: entry ? entry.version : null,
                        fencingToken: owner.fencingToken,
                        fenceKey,
                    })
                    return {
                        submissions: keepSubmissions ? submissions : [],
                        closeRequests,
                    }
                } catch (error) {
                    if (error instanceof PersistenceConflictError) continue
                    throw error
                }
            }
        },
    }
}
