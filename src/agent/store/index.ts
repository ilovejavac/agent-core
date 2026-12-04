import {createHistoryStoreFromPersistence} from "./history-store.ts"
import {createPendingStoreFromPersistence} from "./pending-store.ts"
import {isPersistence, type ManagedSessionStore, type Persistence} from "./types.ts"

export * from "./types.ts"
export * from "./errors.ts"
export {
    encodeSessionStorageKey,
    historyStorageKey,
    pendingStorageKey,
    sessionFenceKey,
} from "./keys.ts"
export {createFilePersistence} from "./file-persistence.ts"
export {createMemoryPersistence} from "./memory-persistence.ts"
export {createMemorySessionLock} from "./memory-lock.ts"
export {createHistoryStoreFromPersistence} from "./history-store.ts"
export {createPendingStoreFromPersistence} from "./pending-store.ts"
export {createAgentLifeFromPersistence} from "./agent-life.ts"

export function createSessionStoreFromPersistence(
    config: Persistence | {history: Persistence; pending: Persistence},
    options?: {pollIntervalMs?: number},
): ManagedSessionStore {
    const historyPersistence = isPersistence(config) ? config : config.history
    const pendingPersistence = isPersistence(config) ? config : config.pending

    const history = createHistoryStoreFromPersistence(historyPersistence)
    const pending = createPendingStoreFromPersistence(pendingPersistence, options)

    return {
        load_history_from_store: history.load_history_from_store,
        append_history_to_store: history.append_history_to_store,
        appendHistoryFenced: history.appendHistoryFenced,
        recall_pending_messages: pending.recall_pending_messages,
        wait_and_recall_pending_messages: pending.wait_and_recall_pending_messages,
        submit_pending_messages: pending.submit_pending_messages,
        enqueueForNewOwner: pending.enqueueForNewOwner,
        enqueueForActiveOwner: pending.enqueueForActiveOwner,
        enqueueControl: pending.enqueueControl,
        peekPending: pending.peekPending,
        recallForOwner: pending.recallForOwner,
        waitAndRecallForOwner: pending.waitAndRecallForOwner,
        inspectFinalPending: pending.inspectFinalPending,
        async fenceSession(id: string, fencingToken: number): Promise<void> {
            await pending.fencePending(id, fencingToken)
            await history.fenceHistory(id, fencingToken)
        },
    }
}
