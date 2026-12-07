import {PersistenceConflictError, StaleFencingTokenError} from "./errors.ts"
import {nowMs, validateFencingToken} from "./keys.ts"
import {assertPersistence, DEFAULT_LIFE_TTL_MS, type ManagedAgentLife, type Persistence} from "./types.ts"

const LIFE_ACTIVE_STORAGE_KEY = "life/active.json"

type StoredLifeRecord = {
    ownerId: string
    expiresAt: number
    fencingToken?: number
}

type StoredLifeMap = Map<string, StoredLifeRecord>

function isValidLifeRecord(value: unknown): value is StoredLifeRecord {
    return typeof value === "object" &&
        value !== null &&
        typeof (value as Partial<StoredLifeRecord>).ownerId === "string" &&
        typeof (value as Partial<StoredLifeRecord>).expiresAt === "number"
}

function parseLifeMap(raw: string | undefined): StoredLifeMap {
    const map: StoredLifeMap = new Map()
    if (!raw) return map
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed)) {
        for (const item of parsed) {
            if (Array.isArray(item) && typeof item[0] === "string" && isValidLifeRecord(item[1])) {
                map.set(item[0], item[1])
            }
        }
        return map
    }
    if (typeof parsed === "object" && parsed !== null) {
        for (const [sessionId, record] of Object.entries(parsed)) {
            if (isValidLifeRecord(record)) {
                map.set(sessionId, record)
            }
        }
    }
    return map
}

function pruneExpiredLife(map: StoredLifeMap, currentNow: number): StoredLifeMap {
    const active: StoredLifeMap = new Map()
    for (const [sessionId, record] of map) {
        if (record.expiresAt > currentNow) {
            active.set(sessionId, record)
        }
    }
    return active
}

function serializeLifeMap(map: StoredLifeMap): string {
    return JSON.stringify(Array.from(map.entries()))
}

/**
 * Internal `AgentLife` business implementation backed by generic `Persistence`.
 * Uses CAS updates on `life/active.json` (stored as an entry-pair array so session IDs
 * like `"__proto__"` and `"constructor"` are handled safely) with TTL expiration and
 * owner/fencing checks so late heartbeats from an old owner can never overwrite a newer owner.
 */
export function createAgentLifeFromPersistence(
    persistence: Persistence,
    options?: {ttlMs?: number},
): ManagedAgentLife {
    assertPersistence(persistence, "life Persistence")
    const ttlMs = options?.ttlMs ?? DEFAULT_LIFE_TTL_MS
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new RangeError(`Invalid life ttlMs: ${ttlMs}`)
    }

    async function writeClaim(id: string, ownerId: string, fencingToken?: number): Promise<void> {
        validateFencingToken(fencingToken)
        while (true) {
            const entry = await persistence.read(LIFE_ACTIVE_STORAGE_KEY)
            const currentNow = nowMs()
            const next = pruneExpiredLife(parseLifeMap(entry?.value), currentNow)
            const existing = next.get(id)
            if (
                fencingToken !== undefined &&
                existing?.fencingToken !== undefined &&
                fencingToken < existing.fencingToken
            ) {
                throw new StaleFencingTokenError(LIFE_ACTIVE_STORAGE_KEY, fencingToken, existing.fencingToken)
            }
            next.set(id, {ownerId, expiresAt: currentNow + ttlMs, fencingToken})
            try {
                await persistence.write(LIFE_ACTIVE_STORAGE_KEY, serializeLifeMap(next), {
                    expectedVersion: entry ? entry.version : null,
                })
                return
            } catch (error) {
                if (error instanceof PersistenceConflictError) continue
                throw error
            }
        }
    }

    return {
        async alive(id: string): Promise<boolean | string> {
            const entry = await persistence.read(LIFE_ACTIVE_STORAGE_KEY)
            if (!entry || entry.value.length === 0) return false
            const map = parseLifeMap(entry.value)
            const record = map.get(id)
            if (!record || record.expiresAt <= nowMs()) return false
            return record.ownerId
        },

        async getActiveSessions() {
            const entry = await persistence.read(LIFE_ACTIVE_STORAGE_KEY)
            if (!entry || entry.value.length === 0) return []
            const active = pruneExpiredLife(parseLifeMap(entry.value), nowMs())
            return Array.from(active, ([sessionId, record]) => ({
                sessionId,
                ownerId: record.ownerId,
            }))
        },

        async report(id: string, ownerId: string, fencingToken?: number): Promise<void> {
            await writeClaim(id, ownerId, fencingToken)
        },

        async renew(id: string, ownerId: string, fencingToken?: number): Promise<boolean> {
            validateFencingToken(fencingToken)
            while (true) {
                const entry = await persistence.read(LIFE_ACTIVE_STORAGE_KEY)
                if (!entry || entry.value.length === 0) return false
                const currentNow = nowMs()
                const next = pruneExpiredLife(parseLifeMap(entry.value), currentNow)
                const current = next.get(id)
                if (!current || current.ownerId !== ownerId) return false
                if (
                    fencingToken !== undefined &&
                    current.fencingToken !== undefined &&
                    fencingToken < current.fencingToken
                ) {
                    return false
                }
                next.set(id, {
                    ownerId,
                    expiresAt: currentNow + ttlMs,
                    fencingToken: current.fencingToken ?? fencingToken,
                })
                try {
                    await persistence.write(LIFE_ACTIVE_STORAGE_KEY, serializeLifeMap(next), {
                        expectedVersion: entry.version,
                    })
                    return true
                } catch (error) {
                    if (error instanceof PersistenceConflictError) continue
                    throw error
                }
            }
        },

        async release(id: string, ownerId: string): Promise<void> {
            while (true) {
                const entry = await persistence.read(LIFE_ACTIVE_STORAGE_KEY)
                if (!entry || entry.value.length === 0) return
                const currentNow = nowMs()
                const map = parseLifeMap(entry.value)
                if (map.get(id)?.ownerId !== ownerId) return
                map.delete(id)
                const next = pruneExpiredLife(map, currentNow)
                try {
                    await persistence.write(LIFE_ACTIVE_STORAGE_KEY, serializeLifeMap(next), {
                        expectedVersion: entry.version,
                    })
                    return
                } catch (error) {
                    if (error instanceof PersistenceConflictError) continue
                    throw error
                }
            }
        },
    }
}
