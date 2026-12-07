import type {AgentEvent} from "../../event.ts"
import {applyFence, historyStorageKey, repairIncompleteTail, sessionFenceKey} from "./keys.ts"
import {assertPersistence, type HistoryStore, type Persistence} from "./types.ts"

export function createHistoryStoreFromPersistence(
    persistence: Persistence,
): Pick<HistoryStore, "load_history_from_store" | "append_history_to_store"> & {
    appendHistoryFenced(id: string, event: AgentEvent, fencingToken?: number): Promise<void>
    fenceHistory(id: string, fencingToken: number): Promise<void>
} {
    assertPersistence(persistence, "history Persistence")
    const cleanKeys = new Set<string>()
    const appendQueues = new Map<string, Promise<void>>()

    function enqueueAppend<T>(key: string, task: () => Promise<T>): Promise<T> {
        const previous = appendQueues.get(key) ?? Promise.resolve()
        const result = previous.then(task)
        const settled = result.then(() => undefined, () => undefined)
        appendQueues.set(key, settled)
        void settled.then(() => {
            if (appendQueues.get(key) === settled) appendQueues.delete(key)
        })
        return result
    }

    async function appendHistoryInternal(id: string, event: AgentEvent, fencingToken?: number): Promise<void> {
        const key = historyStorageKey(id)
        const fenceKey = sessionFenceKey(id)
        await enqueueAppend(key, async () => {
            if (!cleanKeys.has(key)) {
                await repairIncompleteTail(persistence, key, {fencingToken, fenceKey})
                cleanKeys.add(key)
            }
            await persistence.append(key, `${JSON.stringify(event)}\n`, {fencingToken, fenceKey})
        })
    }

    return {
        async load_history_from_store(id: string): Promise<Array<AgentEvent>> {
            const key = historyStorageKey(id)
            await appendQueues.get(key)
            const entry = await persistence.read(key)
            if (!entry || entry.value.length === 0) return []
            const completePrefix = entry.value.slice(0, entry.value.lastIndexOf("\n") + 1)
            return completePrefix
                .split("\n")
                .filter(Boolean)
                .map(line => JSON.parse(line) as AgentEvent)
        },

        async append_history_to_store(id: string, event: AgentEvent): Promise<void> {
            await appendHistoryInternal(id, event, undefined)
        },

        async appendHistoryFenced(id: string, event: AgentEvent, fencingToken?: number): Promise<void> {
            await appendHistoryInternal(id, event, fencingToken)
        },

        async fenceHistory(id: string, fencingToken: number): Promise<void> {
            const key = historyStorageKey(id)
            const fenceKey = sessionFenceKey(id)
            await applyFence(persistence, key, fenceKey, fencingToken)
        },
    }
}
