import {SessionLockTimeoutError} from "./errors.ts"
import type {SessionLock, SessionLockAcquireOptions, SessionLockLease} from "./types.ts"

type LockWaiter = {
    settled: boolean
    resolve(lease: SessionLockLease): void
    reject(error: Error): void
    cleanup(): void
}

type SessionMutexState = {
    locked: boolean
    waiters: LockWaiter[]
}

/**
 * Default in-process per-session FIFO mutex providing exclusive locking,
 * lock-wait timeout, AbortSignal support, and strictly monotonic fencing tokens.
 */
export function createMemorySessionLock(): SessionLock {
    const mutexes = new Map<string, SessionMutexState>()
    let nextFencingToken = 0

    function createLease(sessionId: string, state: SessionMutexState, fencingToken: number): SessionLockLease {
        let released = false
        return {
            sessionId,
            fencingToken,
            async release(): Promise<void> {
                if (released) return
                released = true

                while (state.waiters.length > 0) {
                    const next = state.waiters.shift()!
                    if (next.settled) continue
                    next.settled = true
                    next.cleanup()
                    const token = ++nextFencingToken
                    next.resolve(createLease(sessionId, state, token))
                    return
                }

                state.locked = false
                if (mutexes.get(sessionId) === state && state.waiters.length === 0) {
                    mutexes.delete(sessionId)
                }
            },
        }
    }

    return {
        acquire(sessionId: string, options?: SessionLockAcquireOptions): Promise<SessionLockLease> {
            const timeoutMs = options?.timeoutMs
            const signal = options?.signal

            if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
                return Promise.reject(new RangeError(`Invalid lock timeout: ${timeoutMs}`))
            }
            if (signal?.aborted) {
                return Promise.reject(new SessionLockTimeoutError(sessionId, timeoutMs))
            }

            let state = mutexes.get(sessionId)
            if (!state) {
                state = {locked: false, waiters: []}
                mutexes.set(sessionId, state)
            }

            if (!state.locked) {
                state.locked = true
                const token = ++nextFencingToken
                return Promise.resolve(createLease(sessionId, state, token))
            }

            if (timeoutMs === 0) {
                return Promise.reject(new SessionLockTimeoutError(sessionId, 0))
            }

            return new Promise<SessionLockLease>((resolve, reject) => {
                let timer: ReturnType<typeof setTimeout> | undefined

                const removeWaiter = () => {
                    const idx = state!.waiters.indexOf(waiter)
                    if (idx !== -1) state!.waiters.splice(idx, 1)
                }

                const onAbort = () => {
                    if (waiter.settled) return
                    waiter.settled = true
                    removeWaiter()
                    waiter.cleanup()
                    reject(new SessionLockTimeoutError(sessionId, timeoutMs))
                }

                const waiter: LockWaiter = {
                    settled: false,
                    resolve,
                    reject,
                    cleanup() {
                        if (timer !== undefined) {
                            clearTimeout(timer)
                            timer = undefined
                        }
                        signal?.removeEventListener("abort", onAbort)
                    },
                }

                if (timeoutMs !== undefined) {
                    timer = setTimeout(() => {
                        if (waiter.settled) return
                        waiter.settled = true
                        removeWaiter()
                        waiter.cleanup()
                        reject(new SessionLockTimeoutError(sessionId, timeoutMs))
                    }, timeoutMs)
                }

                signal?.addEventListener("abort", onAbort, {once: true})
                state!.waiters.push(waiter)
            })
        },
    }
}
