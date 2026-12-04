import type {AgentCore} from "../agent/core.ts"
import {
    StaleFencingTokenError,
    isManagedSessionStore,
    type HistoryStore,
    type PendingMessage,
    type SessionLock,
} from "../agent"
import type {Submission} from "../model.ts"
import {beginClose, isMatchingCloseRequest, nowMs, type SessionState} from "./types.ts"

async function waitAndRecallPending(
    store: HistoryStore,
    id: string,
    signal: AbortSignal,
    state: SessionState,
): Promise<PendingMessage[]> {
    if (isManagedSessionStore(store)) {
        return store.waitAndRecallForOwner(id, signal, {
            generation: state.ownerId,
            fencingToken: state.fencingToken,
        })
    }
    return store.wait_and_recall_pending_messages(id, signal)
}

async function pollPendingBatch(
    store: HistoryStore,
    id: string,
    state: SessionState,
): Promise<PendingMessage[]> {
    const wait = new AbortController()
    state.pendingWait = wait
    try {
        return await waitAndRecallPending(store, id, wait.signal, state)
    } catch (error) {
        if (error instanceof StaleFencingTokenError) {
            state.staleFenced = true
            throw error
        }
        if (!wait.signal.aborted) throw error
        return []
    } finally {
        if (state.pendingWait === wait) state.pendingWait = undefined
    }
}

async function inspectFinalPendingUnderLock(
    store: HistoryStore,
    lock: SessionLock,
    id: string,
    state: SessionState,
    deferred: readonly PendingMessage[],
): Promise<boolean> {
    const shutdownLock = await lock.acquire(id)
    state.shutdownLock = shutdownLock

    try {
        let hasMore = false
        const currentNow = nowMs()

        if (isManagedSessionStore(store)) {
            const inspection = await store.inspectFinalPending(
                id,
                {generation: state.ownerId, fencingToken: state.fencingToken},
                deferred,
                state.closing,
                currentNow,
            )
            for (const closeReq of inspection.closeRequests) {
                state.closeRequests.push(closeReq)
                beginClose(state)
            }
            hasMore = !state.closing && inspection.submissions.length > 0
        } else {
            const finalBatch = await store.recall_pending_messages(id)
            const combined = [...deferred, ...finalBatch]
            const submissions: Submission[] = []
            for (const message of combined) {
                if ("kind" in message) {
                    if (isMatchingCloseRequest(message, state.ownerId, currentNow)) {
                        state.closeRequests.push(message)
                        beginClose(state)
                    }
                    continue
                }
                submissions.push(message)
            }
            if (!state.closing && submissions.length > 0) {
                for (const message of submissions) {
                    await store.submit_pending_messages(message)
                }
                hasMore = true
            }
        }

        if (hasMore && !state.closing) {
            state.shutdownLock = undefined
            await shutdownLock.release().catch(error => console.error("释放会话锁失败", id, error))
            return true
        }

        // Queue is empty (or session is closing): keep holding shutdownLock
        // through draining, agent disposal, final history writes, and owner release.
        return false
    } catch (error) {
        if (error instanceof StaleFencingTokenError) {
            state.staleFenced = true
            state.shutdownLock = undefined
            await shutdownLock.release().catch(() => undefined)
        }
        throw error
    }
}

export async function runAgentLoop(
    store: HistoryStore,
    lock: SessionLock,
    id: string,
    agent: AgentCore,
    state: SessionState,
): Promise<boolean> {
    const running = new Set<Promise<void>>()
    const deferred: PendingMessage[] = []
    const firstBatch = await pollPendingBatch(store, id, state)

    if (firstBatch.length === 0) {
        state.stopping = true
        return await inspectFinalPendingUnderLock(store, lock, id, state, deferred)
    }

    const dispatch = (batch: PendingMessage[]) => {
        for (const message of batch) {
            if ("kind" in message) {
                if (isMatchingCloseRequest(message, state.ownerId, nowMs())) {
                    state.closeRequests.push(message)
                    beginClose(state)
                }
                continue
            }
            if (state.closing) continue
            const task = agent.handleInput(message.operation, message.options)
                .catch(error => console.error("处理操作失败", id, message.operation.kind, error))
            running.add(task)
            void task.finally(() => running.delete(task))
        }
    }

    dispatch(firstBatch)

    let idle = false
    const waitForIdle = async (): Promise<void> => {
        while (true) {
            await Promise.all([...running])
            if (running.size > 0) continue
            await agent.waitForEnd()
            if (running.size === 0) return
        }
    }
    const idleDone = waitForIdle().then(() => {
        idle = true
        state.stopping = true
        state.pendingWait?.abort()
    }).catch(error => {
        console.error("等待会话空闲失败", id, error)
        idle = true
        state.stopping = true
        state.pendingWait?.abort()
    })

    while (!idle && !state.closing && !state.staleFenced) {
        const batch = await pollPendingBatch(store, id, state)
        if (batch.length > 0) {
            if (idle || state.stopping) {
                deferred.push(...batch)
            } else {
                dispatch(batch)
            }
        }
    }

    await idleDone
    await Promise.all([...running])
    await agent.waitForEnd().catch(error => console.error("等待会话结束失败", id, error))
    if (state.staleFenced) return false
    state.stopping = true
    return await inspectFinalPendingUnderLock(store, lock, id, state, deferred)
}
