import {PersistenceConflictError} from "./errors.ts"
import {advanceFence, assertNotStale, createKeyWaiters} from "./keys.ts"
import type {
    Persistence,
    PersistenceAppendOptions,
    PersistenceEntry,
    PersistenceVersion,
    PersistenceWriteOptions,
    PersistenceWriteResult,
} from "./types.ts"

/**
 * In-memory `Persistence` reference implementation supporting atomic CAS writes,
 * atomic appends, and monotonic fencing tokens.
 */
export function createMemoryPersistence(): Persistence {
    const entries = new Map<string, {value: string; seq: number; version: PersistenceVersion}>()
    const keyFenceMap = new Map<string, string>()
    const fences = new Map<string, number>()
    const keyWaiters = createKeyWaiters()

    function readSnapshot(key: string): PersistenceEntry | undefined {
        const entry = entries.get(key)
        if (!entry) return undefined
        const fenceScope = keyFenceMap.get(key) ?? key
        return {
            value: entry.value,
            version: entry.version,
            fencingToken: fences.get(fenceScope),
        }
    }

    return {
        async read(key: string): Promise<PersistenceEntry | undefined> {
            return readSnapshot(key)
        },

        async waitAndRead(
            key: string,
            afterVersion: PersistenceVersion | null,
            signal: AbortSignal,
        ): Promise<PersistenceEntry | undefined> {
            while (!signal.aborted) {
                const entry = readSnapshot(key)
                const currentVersion = entry ? entry.version : null
                if (currentVersion !== afterVersion) {
                    return entry
                }
                await keyWaiters.wait(key, signal)
            }
            return undefined
        },

        async write(key: string, value: string, options?: PersistenceWriteOptions): Promise<PersistenceWriteResult> {
            const fenceKey = options?.fenceKey ?? keyFenceMap.get(key) ?? key
            assertNotStale(fences, key, fenceKey, options?.fencingToken)
            if (options?.fenceKey) keyFenceMap.set(key, options.fenceKey)

            const current = entries.get(key)
            if (options?.expectedVersion !== undefined) {
                if (options.expectedVersion === null) {
                    if (current !== undefined) {
                        throw new PersistenceConflictError(key, null, current.version)
                    }
                } else if (current?.version !== options.expectedVersion) {
                    throw new PersistenceConflictError(key, options.expectedVersion, current?.version)
                }
            }

            const seq = (current?.seq ?? 0) + 1
            const version = String(seq)
            entries.set(key, {value, seq, version})
            advanceFence(fences, fenceKey, options?.fencingToken)
            keyWaiters.notify(key)
            return {version}
        },

        async append(key: string, chunk: string, options?: PersistenceAppendOptions): Promise<PersistenceWriteResult> {
            const fenceKey = options?.fenceKey ?? keyFenceMap.get(key) ?? key
            assertNotStale(fences, key, fenceKey, options?.fencingToken)
            if (options?.fenceKey) keyFenceMap.set(key, options.fenceKey)

            const current = entries.get(key)
            if (chunk.length === 0) {
                advanceFence(fences, fenceKey, options?.fencingToken)
                return {version: current?.version ?? "0"}
            }

            const seq = (current?.seq ?? 0) + 1
            const version = String(seq)
            entries.set(key, {
                value: (current?.value ?? "") + chunk,
                seq,
                version,
            })
            advanceFence(fences, fenceKey, options?.fencingToken)
            keyWaiters.notify(key)
            return {version}
        },

        async fence(key: string, fencingToken: number, options?: {fenceKey?: string}): Promise<void> {
            const fenceKey = options?.fenceKey ?? keyFenceMap.get(key) ?? key
            assertNotStale(fences, key, fenceKey, fencingToken)
            if (options?.fenceKey) keyFenceMap.set(key, options.fenceKey)
            advanceFence(fences, fenceKey, fencingToken)
        },
    }
}
