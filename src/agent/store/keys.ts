import {createHash} from "node:crypto"
import {PersistenceConflictError, StaleFencingTokenError} from "./errors.ts"
import type {Persistence} from "./types.ts"

export const nowMs = (): number => typeof Temporal !== "undefined"
    ? Temporal.Now.instant().epochMilliseconds
    : Date.now()

/**
 * Encode an arbitrary session identifier into a collision-free, filesystem-safe
 * single path segment. Lowercase ASCII alphanumerics, `-`, and `_` are preserved
 * verbatim so common IDs like `"session"` stay human-readable
 * (`sessions/rollout-session.jsonl`).
 */
export function encodeSessionStorageKey(sessionId: string): string {
    if (sessionId.length === 0) return "%"
    const bytes = new TextEncoder().encode(sessionId)
    let encoded = ""
    for (const byte of bytes) {
        const isLower = byte >= 0x61 && byte <= 0x7a
        const isDigit = byte >= 0x30 && byte <= 0x39
        const isSafePunct = byte === 0x2d || byte === 0x5f // '-' or '_'
        if (isLower || isDigit || isSafePunct) {
            encoded += String.fromCharCode(byte)
        } else {
            encoded += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`
        }
    }
    if (encoded.length <= 160) return encoded
    const hash = createHash("sha256").update(sessionId).digest("hex")
    return `${encoded.slice(0, 80)}~${hash}`
}

export function historyStorageKey(sessionId: string): string {
    return `sessions/rollout-${encodeSessionStorageKey(sessionId)}.jsonl`
}

export function pendingStorageKey(sessionId: string): string {
    return `pending/${encodeSessionStorageKey(sessionId)}.jsonl`
}

/**
 * Logical fence scope shared by a session's history and pending writes.
 * This is not a storage path; `sessions/` is reserved for persisted files.
 */
export function sessionFenceKey(sessionId: string): string {
    return `session/${encodeSessionStorageKey(sessionId)}`
}

export function validateFencingToken(token: number | undefined): void {
    if (token === undefined) return
    if (!Number.isSafeInteger(token) || token < 1) {
        throw new RangeError(`Invalid fencing token: ${token}`)
    }
}

export function assertNotStale(
    fences: Map<string, number>,
    key: string,
    fenceKey: string,
    fencingToken: number | undefined,
): void {
    if (fencingToken === undefined) return
    validateFencingToken(fencingToken)
    const current = fences.get(fenceKey)
    if (current !== undefined && fencingToken < current) {
        throw new StaleFencingTokenError(key, fencingToken, current)
    }
}

export function advanceFence(
    fences: Map<string, number>,
    fenceKey: string,
    fencingToken: number | undefined,
): void {
    if (fencingToken === undefined) return
    const current = fences.get(fenceKey) ?? 0
    if (fencingToken > current) {
        fences.set(fenceKey, fencingToken)
    }
}

export function createKeyWaiters(): {
    wait(key: string, signal: AbortSignal): Promise<void>
    notify(key: string): void
} {
    const waiters = new Map<string, Set<() => void>>()

    return {
        notify(key: string): void {
            const set = waiters.get(key)
            if (!set || set.size === 0) return
            for (const wake of [...set]) {
                wake()
            }
        },

        wait(key: string, signal: AbortSignal): Promise<void> {
            return new Promise<void>(resolve => {
                let settled = false
                const finish = () => {
                    if (settled) return
                    settled = true
                    signal.removeEventListener("abort", finish)
                    const set = waiters.get(key)
                    if (set) {
                        set.delete(finish)
                        if (set.size === 0) waiters.delete(key)
                    }
                    resolve()
                }
                let set = waiters.get(key)
                if (!set) {
                    set = new Set()
                    waiters.set(key, set)
                }
                set.add(finish)
                signal.addEventListener("abort", finish, {once: true})
                if (signal.aborted) finish()
            })
        },
    }
}

export async function applyFence(
    persistence: Persistence,
    key: string,
    fenceKey: string,
    fencingToken: number,
): Promise<void> {
    if (persistence.fence) {
        await persistence.fence(key, fencingToken, {fenceKey})
        return
    }
    await persistence.append(key, "", {fencingToken, fenceKey})
}

export async function repairIncompleteTail(
    persistence: Persistence,
    key: string,
    options?: {fencingToken?: number; fenceKey?: string},
): Promise<void> {
    while (true) {
        const existing = await persistence.read(key)
        if (!existing || existing.value.length === 0 || existing.value.endsWith("\n")) return
        const repaired = existing.value.slice(0, existing.value.lastIndexOf("\n") + 1)
        try {
            await persistence.write(key, repaired, {
                expectedVersion: existing.version,
                fencingToken: options?.fencingToken,
                fenceKey: options?.fenceKey,
            })
            return
        } catch (error) {
            if (error instanceof PersistenceConflictError) continue
            throw error
        }
    }
}
