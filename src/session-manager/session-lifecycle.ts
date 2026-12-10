import type {AgentCore} from "../agent/core.ts"
import {
    StaleFencingTokenError,
    isManagedAgentLife,
    isManagedSessionStore,
    type HistoryStore,
    type SessionLock,
} from "../agent"
import type {AgentLife, AgentOptions, SkillCatalog, TurnCredentials} from "../model.ts"
import {runAgentLoop} from "./agent-loop.ts"
import type {ListenerRegistry} from "./listener-registry.ts"
import {beginClose, type CoreAgentFactory, type SessionState} from "./types.ts"

export type SessionLifecycleDeps = {
    store: HistoryStore
    life: AgentLife
    lock: SessionLock
    listeners: ListenerRegistry
    getCatalog: (cwd?: string) => Promise<SkillCatalog>
    getCoreAgent: CoreAgentFactory
    onSessionRemoved: (id: string, state: SessionState) => void
}

export async function runSession(
    deps: SessionLifecycleDeps,
    id: string,
    ready: Promise<AgentCore>,
    state: SessionState,
    options: AgentOptions,
    credentials: TurnCredentials,
): Promise<void> {
    let agent = await ready
    while (true) {
        const hasMore = await runAgentLifecycle(deps, id, agent, state)
        state.agent = undefined
        if (state.closing || !hasMore || state.staleFenced) return

        state.stopping = false
        const skills = (await deps.getCatalog(options.cwd)).skills
        agent = await deps.getCoreAgent(id, options, skills, credentials)
        state.agent = agent
        if (state.closing) beginClose(state)
    }
}

async function runAgentLifecycle(
    deps: SessionLifecycleDeps,
    id: string,
    agent: AgentCore,
    state: SessionState,
): Promise<boolean> {
    const {store, life, lock, listeners} = deps
    let historyWrites = Promise.resolve()

    const unsubscribe = agent.subscribe(event => {
        if (state.staleFenced) return
        if (event.type !== "message.delta" && event.type !== "tool.execution.updated") {
            historyWrites = historyWrites.then(async () => {
                if (state.staleFenced) return
                if (isManagedSessionStore(store)) {
                    await store.appendHistoryFenced(id, event, state.fencingToken)
                } else {
                    await store.append_history_to_store(id, event)
                }
            }).catch(error => {
                if (error instanceof StaleFencingTokenError) {
                    state.staleFenced = true
                    state.pendingWait?.abort()
                }
                console.error("事件写入历史失败", id, event.type, error)
            })
        }
        if (event.type === "context.compaction.result") return
        listeners.push(id, event)
    })

    agent.startHeartbeat(async () => {
        if (state.released || state.staleFenced) return
        if (isManagedSessionStore(store)) {
            try {
                await store.fenceSession(id, state.fencingToken)
            } catch (error) {
                if (error instanceof StaleFencingTokenError) {
                    state.staleFenced = true
                    state.pendingWait?.abort()
                    return
                }
                throw error
            }
        }
        if (isManagedAgentLife(life) && life.renew) {
            const renewed = await life.renew(id, state.ownerId, state.fencingToken)
            if (!renewed) {
                state.staleFenced = true
                state.pendingWait?.abort()
            }
            return
        }
        const currentOwner = await life.alive(id)
        if (typeof currentOwner === "string" && currentOwner !== state.ownerId) {
            state.staleFenced = true
            state.pendingWait?.abort()
            return
        }
        await life.report(id, state.ownerId)
    })

    let failed = false
    try {
        return await runAgentLoop(store, lock, id, agent, state)
    } catch (error) {
        failed = true
        if (error instanceof StaleFencingTokenError) {
            state.staleFenced = true
        }
        throw error
    } finally {
        if (failed && !state.shutdownLock && !state.staleFenced) {
            try {
                state.shutdownLock = await lock.acquire(id)
            } catch (lockError) {
                console.error("异常退出获取会话锁失败", id, lockError)
            }
        }
        try {
            await state.interrupting
            await agent.dispose()
        } finally {
            unsubscribe()
            // Detach and start draining the live listener smoother without blocking
            // the shutdown lock; finalizeOwnership releases lock right after historyWrites.
            const listenerFlush = listeners.flush(id)
            if (listenerFlush) state.listenerFlushes.push(listenerFlush)
            await historyWrites
        }
    }
}

export async function finalizeOwnership(
    deps: SessionLifecycleDeps,
    id: string,
    state: SessionState,
): Promise<void> {
    const {store, life, lock, onSessionRemoved} = deps
    let heldLock = state.shutdownLock
    state.shutdownLock = undefined
    if (!heldLock && !state.staleFenced) {
        try {
            heldLock = await lock.acquire(id)
        } catch (error) {
            console.error("释放会话锁获取失败", id, error)
        }
    }
    try {
        state.released = true
        let stillOwner = !state.staleFenced
        if (stillOwner && isManagedSessionStore(store)) {
            try {
                await store.fenceSession(id, state.fencingToken)
            } catch (error) {
                if (error instanceof StaleFencingTokenError) {
                    state.staleFenced = true
                } else {
                    console.error("校验会话栅栏失败", id, error)
                }
                stillOwner = false
            }
        }
        if (stillOwner) {
            try {
                const currentOwner = await life.alive(id)
                if (currentOwner !== state.ownerId) {
                    stillOwner = false
                }
            } catch (error) {
                console.error("校验会话所有权失败", id, error)
                stillOwner = false
            }
        }
        if (stillOwner && heldLock && isManagedSessionStore(store)) {
            await store.fenceSession(id, heldLock.fencingToken).catch(error => {
                if (!(error instanceof StaleFencingTokenError)) {
                    console.error("更新会话栅栏失败", id, error)
                }
            })
        }
        await life.release?.(id, state.ownerId)
    } finally {
        onSessionRemoved(id, state)
        await heldLock?.release().catch(error => console.error("释放会话锁失败", id, error))
    }
}
