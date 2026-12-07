import {randomUUID} from "node:crypto"
import {constants as fsConstants} from "node:fs"
import fsp, {type FileHandle} from "node:fs/promises"
import {basename, dirname, join, resolve, sep} from "node:path"
import {PersistenceConflictError} from "./errors.ts"
import {advanceFence, assertNotStale, createKeyWaiters, validateFencingToken} from "./keys.ts"
import type {
    Persistence,
    PersistenceAppendOptions,
    PersistenceEntry,
    PersistenceVersion,
    PersistenceWriteOptions,
    PersistenceWriteResult,
} from "./types.ts"

type FileKeyState = {
    seq: number
    knownStat?: string
    version?: PersistenceVersion
    cachedBuffer?: Buffer
}

const MEMCACHE_APPEND_MAX_BYTES = 256 * 1024 // 256 KiB: cache buffer in RAM; larger files use COPYFILE_FICLONE
const MAX_CACHED_BUFFERS = 64 // Bound total cached file buffers across historical sessions (<= 16 MiB)
const fileWaiters = createKeyWaiters()

function resolvePersistencePath(rootDir: string, key: string): string {
    if (key.length === 0 || key.includes("\0") || key.includes("\\") || key.startsWith("/")) {
        throw new Error(`Invalid persistence key: "${key}"`)
    }
    const segments = key.split("/")
    for (const segment of segments) {
        if (segment.length === 0 || segment === "." || segment === "..") {
            throw new Error(`Invalid persistence key: "${key}"`)
        }
    }
    const normalizedRoot = resolve(rootDir)
    const fullPath = resolve(normalizedRoot, ...segments)
    const prefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`
    if (!fullPath.startsWith(prefix)) {
        throw new Error(`Persistence key escapes root directory: "${key}"`)
    }
    return fullPath
}

async function syncDirectoryBestEffort(dir: string): Promise<void> {
    let dirHandle: FileHandle | undefined
    try {
        dirHandle = await fsp.open(dir, "r")
        await dirHandle.sync()
    } catch {
        // Directory fsync is unsupported on some platforms/filesystems (e.g. Windows/EISDIR).
    } finally {
        await dirHandle?.close().catch(() => undefined)
    }
}

function formatStatSignature(stats: {ino: bigint; size: bigint; mtimeNs: bigint}): string {
    return `${stats.ino}:${stats.size}:${stats.mtimeNs}`
}

const MAX_SYMLINK_HOPS = 40

/**
 * Resolve symlinks along `targetPath` even when leaf files or parent directories
 * do not exist yet (including dangling symlinks), so multiple `FilePersistence`
 * instances referencing the same physical directory via symlinks share identical waiter keys.
 */
async function resolveCanonicalWaitKey(targetPath: string): Promise<string> {
    const missingSegments: string[] = []
    let current = resolve(targetPath)
    let symlinkHops = 0

    while (true) {
        try {
            const realExisting = await fsp.realpath(current)
            return missingSegments.length === 0
                ? realExisting
                : join(realExisting, ...missingSegments.reverse())
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                throw error
            }
            if (symlinkHops < MAX_SYMLINK_HOPS) {
                try {
                    const linkTarget = await fsp.readlink(current)
                    symlinkHops++
                    current = resolve(dirname(current), linkTarget)
                    continue
                } catch {
                    // Not a symlink (truly missing path segment); walk up to parent.
                }
            }
            const parent = dirname(current)
            if (parent === current) {
                return resolve(targetPath)
            }
            missingSegments.push(basename(current))
            current = parent
        }
    }
}

/**
 * Local file-backed `Persistence` for a data directory owned by one Node.js or Bun process.
 */
export function createFilePersistence(rootDir: string): Persistence {
    const normalizedRoot = resolve(rootDir)
    const queues = new Map<string, Promise<void>>()
    const keyStates = new Map<string, FileKeyState>()
    const cachedBufferKeys = new Set<string>()
    const keyFenceMap = new Map<string, string>()
    const fences = new Map<string, number>()
    const createdDirs = new Set<string>()

    function setCachedBuffer(key: string, state: FileKeyState, buf: Buffer | undefined): void {
        cachedBufferKeys.delete(key)
        if (!buf || buf.length > MEMCACHE_APPEND_MAX_BYTES) {
            state.cachedBuffer = undefined
            return
        }
        state.cachedBuffer = buf
        cachedBufferKeys.add(key)
        while (cachedBufferKeys.size > MAX_CACHED_BUFFERS) {
            const oldestKey = cachedBufferKeys.values().next().value
            if (oldestKey === undefined) break
            cachedBufferKeys.delete(oldestKey)
            const oldestState = keyStates.get(oldestKey)
            if (oldestState) oldestState.cachedBuffer = undefined
        }
    }

    function getKeyState(key: string): FileKeyState {
        let state = keyStates.get(key)
        if (!state) {
            state = {seq: 0}
            keyStates.set(key, state)
        }
        return state
    }

    async function ensureDir(dir: string): Promise<void> {
        if (createdDirs.has(dir)) return
        await fsp.mkdir(dir, {recursive: true, mode: 0o700})
        createdDirs.add(dir)
    }

    function enqueue<T>(queueKey: string, task: () => Promise<T>): Promise<T> {
        const previous = queues.get(queueKey) ?? Promise.resolve()
        const result = previous.then(task)
        const settled = result.then(() => undefined, () => undefined)
        queues.set(queueKey, settled)
        void settled.then(() => {
            if (queues.get(queueKey) === settled) queues.delete(queueKey)
        })
        return result
    }

    function runSerialized<T>(key: string, fenceKey: string | undefined, task: () => Promise<T>): Promise<T> {
        const effectiveFence = fenceKey ?? keyFenceMap.get(key)
        if (!effectiveFence || effectiveFence === key) {
            return enqueue(`key:${key}`, task)
        }
        return enqueue(`fence:${effectiveFence}`, () => enqueue(`key:${key}`, task))
    }

    async function readStatAndVersion(key: string, filename: string): Promise<PersistenceVersion | undefined> {
        const state = getKeyState(key)
        try {
            const stats = await fsp.stat(filename, {bigint: true})
            const sig = formatStatSignature(stats)
            if (state.knownStat !== sig || state.version === undefined) {
                state.seq++
                state.knownStat = sig
                state.version = `${state.seq}:${sig}`
                setCachedBuffer(key, state, undefined)
            }
            return state.version
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                state.knownStat = undefined
                state.version = undefined
                setCachedBuffer(key, state, undefined)
                return undefined
            }
            throw error
        }
    }

    async function readEntryUnlocked(key: string, filename: string): Promise<PersistenceEntry | undefined> {
        const state = getKeyState(key)
        let handle: FileHandle | undefined
        try {
            handle = await fsp.open(filename, "r")
            const [rawBuffer, stats] = await Promise.all([
                handle.readFile(),
                handle.stat({bigint: true}),
            ])
            const value = rawBuffer.toString("utf8")
            const sig = formatStatSignature(stats)
            if (state.knownStat !== sig || state.version === undefined) {
                state.seq++
                state.knownStat = sig
                state.version = `${state.seq}:${sig}`
            }
            setCachedBuffer(key, state, rawBuffer)
            const fenceScope = keyFenceMap.get(key) ?? key
            return {
                value,
                version: state.version,
                fencingToken: fences.get(fenceScope),
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                state.knownStat = undefined
                state.version = undefined
                setCachedBuffer(key, state, undefined)
                return undefined
            }
            throw error
        } finally {
            await handle?.close().catch(() => undefined)
        }
    }

    async function commitStagedWrite(
        dir: string,
        filename: string,
        stage: (tmpFilename: string) => Promise<FileHandle>,
    ): Promise<string> {
        await ensureDir(dir)
        // Fixed-length sibling temp file so long key basenames never trigger ENAMETOOLONG.
        const tmpFilename = join(dir, `.tmp-${process.pid}-${randomUUID()}`)
        let tmpHandle: FileHandle | undefined
        try {
            tmpHandle = await stage(tmpFilename)
            await tmpHandle.sync()
            // Capture stat BEFORE closing & renaming so a post-rename stat failure
            // can never turn an already-committed write into an error.
            const tmpStats = await tmpHandle.stat({bigint: true})
            const committedSig = formatStatSignature(tmpStats)
            await tmpHandle.close()
            tmpHandle = undefined
            await fsp.rename(tmpFilename, filename)
            return committedSig
        } catch (error) {
            await tmpHandle?.close().catch(() => undefined)
            await fsp.unlink(tmpFilename).catch(() => undefined)
            throw error
        }
    }

    return {
        async read(key: string): Promise<PersistenceEntry | undefined> {
            const filename = resolvePersistencePath(normalizedRoot, key)
            return runSerialized(key, undefined, () => readEntryUnlocked(key, filename))
        },

        async waitAndRead(
            key: string,
            afterVersion: PersistenceVersion | null,
            signal: AbortSignal,
        ): Promise<PersistenceEntry | undefined> {
            const filename = resolvePersistencePath(normalizedRoot, key)
            if (signal.aborted) return undefined

            while (!signal.aborted) {
                const outcome = await runSerialized(key, undefined, async () => {
                    if (signal.aborted) {
                        return {ready: true as const, entry: undefined}
                    }
                    const waitKey = await resolveCanonicalWaitKey(filename)
                    const stopWaiting = new AbortController()
                    const waitPromise = fileWaiters.wait(waitKey, AbortSignal.any([signal, stopWaiting.signal]))
                    let waiting = false
                    try {
                        const version = await readStatAndVersion(key, filename)
                        if ((version ?? null) !== afterVersion && !signal.aborted) {
                            const entry = await readEntryUnlocked(key, filename)
                            if ((entry?.version ?? null) !== afterVersion) {
                                return {ready: true as const, entry}
                            }
                        }
                        waiting = true
                        return {ready: false as const, waitPromise}
                    } finally {
                        if (!waiting) stopWaiting.abort()
                    }
                })

                if (outcome.ready) {
                    return signal.aborted ? undefined : outcome.entry
                }
                await outcome.waitPromise
            }
            return undefined
        },

        async write(key: string, value: string, options?: PersistenceWriteOptions): Promise<PersistenceWriteResult> {
            const filename = resolvePersistencePath(normalizedRoot, key)
            const fenceKey = options?.fenceKey ?? keyFenceMap.get(key) ?? key
            validateFencingToken(options?.fencingToken)
            return runSerialized(key, options?.fenceKey, async () => {
                assertNotStale(fences, key, fenceKey, options?.fencingToken)
                if (options?.fenceKey) keyFenceMap.set(key, options.fenceKey)

                const state = getKeyState(key)
                if (options?.expectedVersion !== undefined) {
                    const actualVersion = await readStatAndVersion(key, filename)
                    if (options.expectedVersion === null) {
                        if (actualVersion !== undefined) {
                            throw new PersistenceConflictError(key, null, actualVersion)
                        }
                    } else if (actualVersion !== options.expectedVersion) {
                        throw new PersistenceConflictError(key, options.expectedVersion, actualVersion)
                    }
                }

                const dir = dirname(filename)
                const payloadBuffer = Buffer.from(value, "utf8")
                const committedSig = await commitStagedWrite(dir, filename, async tmpFilename => {
                    const handle = await fsp.open(tmpFilename, "wx", 0o600)
                    await handle.writeFile(payloadBuffer)
                    return handle
                })

                // Point of no return: rename succeeded and data is durably committed.
                await syncDirectoryBestEffort(dir)
                state.seq++
                state.knownStat = committedSig
                state.version = `${state.seq}:${committedSig}`
                setCachedBuffer(key, state, payloadBuffer)
                advanceFence(fences, fenceKey, options?.fencingToken)
                const notifyKey = await resolveCanonicalWaitKey(filename).catch(() => filename)
                fileWaiters.notify(notifyKey)
                return {version: state.version}
            })
        },

        async append(key: string, chunk: string, options?: PersistenceAppendOptions): Promise<PersistenceWriteResult> {
            const filename = resolvePersistencePath(normalizedRoot, key)
            const fenceKey = options?.fenceKey ?? keyFenceMap.get(key) ?? key
            validateFencingToken(options?.fencingToken)
            return runSerialized(key, options?.fenceKey, async () => {
                assertNotStale(fences, key, fenceKey, options?.fencingToken)
                if (options?.fenceKey) keyFenceMap.set(key, options.fenceKey)
                const state = getKeyState(key)

                if (chunk.length === 0) {
                    advanceFence(fences, fenceKey, options?.fencingToken)
                    const existing = await readStatAndVersion(key, filename)
                    if (existing !== undefined) return {version: existing}
                    state.seq++
                    return {version: `${state.seq}:empty`}
                }

                let existedBefore = false
                let sizeBefore = 0
                let currentSig: string | undefined
                try {
                    const existingStats = await fsp.stat(filename, {bigint: true})
                    existedBefore = true
                    sizeBefore = Number(existingStats.size)
                    currentSig = formatStatSignature(existingStats)
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
                    state.knownStat = undefined
                    state.version = undefined
                    setCachedBuffer(key, state, undefined)
                }

                const dir = dirname(filename)
                const chunkBuffer = Buffer.from(chunk, "utf8")
                const nextSize = sizeBefore + chunkBuffer.length
                let nextCachedBuffer: Buffer | undefined

                // Always stage appends into a sibling temp file, fsync, and atomically rename.
                // This guarantees an fsync failure (even if truncate/unlink also fail) NEVER
                // modifies the live file at ANY size, across restarts or subsequent retries.
                const committedSig = await commitStagedWrite(dir, filename, async tmpFilename => {
                    if (existedBefore && nextSize > MEMCACHE_APPEND_MAX_BYTES) {
                        // O(1) copy-on-write clone on APFS/Btrfs/XFS, kernel copy fallback elsewhere.
                        await fsp.copyFile(
                            filename,
                            tmpFilename,
                            fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE,
                        )
                        const handle = await fsp.open(tmpFilename, "a", 0o600)
                        await handle.appendFile(chunkBuffer)
                        return handle
                    }

                    let existingPrefix: Buffer
                    if (!existedBefore || sizeBefore === 0) {
                        existingPrefix = Buffer.alloc(0)
                    } else if (state.cachedBuffer !== undefined && currentSig === state.knownStat) {
                        existingPrefix = state.cachedBuffer
                    } else {
                        existingPrefix = await fsp.readFile(filename)
                    }
                    const combined = existingPrefix.length === 0
                        ? chunkBuffer
                        : Buffer.concat([existingPrefix, chunkBuffer])
                    const handle = await fsp.open(tmpFilename, "wx", 0o600)
                    await handle.writeFile(combined)
                    if (combined.length <= MEMCACHE_APPEND_MAX_BYTES) {
                        nextCachedBuffer = combined
                    }
                    return handle
                })

                // Point of no return: rename succeeded and appended data is durably committed.
                await syncDirectoryBestEffort(dir)
                state.seq++
                state.knownStat = committedSig
                state.version = `${state.seq}:${committedSig}`
                setCachedBuffer(key, state, nextCachedBuffer)
                advanceFence(fences, fenceKey, options?.fencingToken)
                const notifyKey = await resolveCanonicalWaitKey(filename).catch(() => filename)
                fileWaiters.notify(notifyKey)
                return {version: state.version}
            })
        },

        async fence(key: string, fencingToken: number, options?: {fenceKey?: string}): Promise<void> {
            resolvePersistencePath(normalizedRoot, key)
            const fenceKey = options?.fenceKey ?? keyFenceMap.get(key) ?? key
            validateFencingToken(fencingToken)
            await runSerialized(key, options?.fenceKey, async () => {
                assertNotStale(fences, key, fenceKey, fencingToken)
                if (options?.fenceKey) keyFenceMap.set(key, options.fenceKey)
                advanceFence(fences, fenceKey, fencingToken)
            })
        },
    }
}
