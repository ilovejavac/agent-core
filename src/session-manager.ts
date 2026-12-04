import type {
    ActivitySession,
    AgentEventListener,
    AgentLife,
    AgentOptions,
    AgentSkill,
    SkillCatalog,
    SubmitRequest,
    TurnCredentials,
} from "./model.ts"
import type {AgentEvent} from "./event.ts"
import type {HistoryStore, PendingMessage, SessionCloseRequest} from "./agent"
import type {AgentCore} from "./agent/core.ts"
import {createAgentEventSmoother} from "./buffer.ts"
import {createSkillIndex, skillIndexKey} from "./agent/skills.ts"

const closeReplyPrefix = "@agent-core/close/"
const remoteCloseTimeout = 30_000
const ownerCheckInterval = 500

type SessionState = {
    ownerId: string
    closing: boolean
    stopping: boolean
    options: AgentOptions
    pendingWait?: AbortController
    agent?: AgentCore
    interrupting?: Promise<void>
    closeRequests: SessionCloseRequest[]
}

type ManagedSession = {
    state: SessionState
    ready: Promise<AgentCore>
    done: Promise<void>
}

type SessionListener = {
    push(event: AgentEvent): void
    flush(): Promise<void> | undefined
}

export class SessionManager {
    private readonly sessions = new Map<string, ManagedSession>()
    private readonly listeners = new Map<string, SessionListener>()
    private readonly getCatalog: () => Promise<SkillCatalog>

    constructor(
        private readonly store: HistoryStore,
        private readonly life: AgentLife,
        private readonly getCoreAgent: (
            id: string, options: AgentOptions, skills: readonly AgentSkill[], credentials: TurnCredentials,
        ) => Promise<AgentCore>,
        catalog: Promise<SkillCatalog> | (() => Promise<SkillCatalog>) = Promise.resolve({skills: [], warnings: []}),
    ) {
        this.getCatalog = typeof catalog === "function" ? catalog : () => catalog
    }

    async getSkills(): Promise<readonly AgentSkill[]> {
        return (await this.getCatalog()).skills
    }

    async getSkill(name: string, path: string): Promise<AgentSkill | undefined> {
        const catalog = await this.getCatalog()
        return createSkillIndex(catalog.skills).get(skillIndexKey(name, path))
    }

    async getActiveSessions(): Promise<ActivitySession[]> {
        return this.life.getActiveSessions?.() ?? []
    }

    bindListener(id: string, listener: AgentEventListener): () => void {
        this.validateSessionId(id)
        if (this.listeners.has(id)) return () => {
        }

        let delivery: ReturnType<typeof createAgentEventSmoother> | undefined
        const binding: SessionListener = {
            push: event => {
                delivery ??= createAgentEventSmoother(async event => {
                    if (this.listeners.get(id) !== binding) return
                    try {
                        await listener.onEvent(event)
                    } catch (error) {
                        console.error("事件发送失败", id, event.type, error)
                    }
                })
                delivery.push(event)
            },
            flush: () => {
                const pending = delivery
                delivery = undefined
                return pending?.end()
            },
        }
        this.listeners.set(id, binding)
        return () => {
            if (this.listeners.get(id) !== binding) return
            this.listeners.delete(id)
            void binding.flush()
        }
    }

    async submit(request: SubmitRequest): Promise<void> {
        const {credentials, ...submission} = request
        this.validateSessionId(submission.session)
        await this.store.submit_pending_messages(submission)

        const {session: id, options} = submission
        while (true) {
            let session = this.sessions.get(id)
            if (!session) {
                const alive = await this.life.alive(id)
                session = this.sessions.get(id)
                if (!session) {
                    if (alive) return
                    session = this.startSession(id, options, credentials)
                }
            }

            if (!session.state.closing && !session.state.stopping) {
                await session.ready
                return
            }

            // A submission can arrive after the closing session's final queue read.
            await session.done.catch(() => undefined)
        }
    }

    async close(id: string): Promise<void> {
        this.validateSessionId(id)
        let session = this.sessions.get(id)
        if (!session) {
            const owner = await this.life.alive(id)
            session = this.sessions.get(id)
            if (!session) {
                if (owner) await this.closeRemoteSession(id, owner)
                return
            }
        }

        this.beginClose(session.state)
        await session.done
    }

    private validateSessionId(id: string): void {
        if (id.startsWith(closeReplyPrefix)) throw new Error(`Reserved session id: ${id}`)
    }

    private beginClose(state: SessionState): void {
        state.closing = true
        state.pendingWait?.abort()
        const agent = state.agent
        if (agent && !state.interrupting) {
            state.interrupting = Promise.resolve()
                .then(() => agent.handleInput({kind: "user-interrupt"}, state.options))
                .catch(error => console.error("中断会话失败", error))
        }
    }

    private async closeRemoteSession(id: string, owner: string | true): Promise<void> {
        const replyTo = `${closeReplyPrefix}${crypto.randomUUID()}`
        const expiresAt = Temporal.Now.instant().epochMilliseconds + remoteCloseTimeout
        const ownerId = typeof owner === "string" ? owner : undefined
        const signal = AbortSignal.timeout(remoteCloseTimeout)
        await this.store.submit_pending_messages({kind: "session-close", session: id, replyTo, expiresAt, ownerId})

        while (!signal.aborted) {
            const wait = ownerId === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(ownerCheckInterval)])
            const batch = await this.store.wait_and_recall_pending_messages(replyTo, wait)
            if (this.readCloseResult(batch)) return
            if (ownerId !== undefined && await this.life.alive(id) !== ownerId) {
                this.readCloseResult(await this.store.recall_pending_messages(replyTo))
                return
            }
        }

        throw new Error(`Timed out waiting for session ${id} to close`)
    }

    private readCloseResult(batch: PendingMessage[]): boolean {
        for (const message of batch) {
            if (!("kind" in message) || message.kind !== "session-close-result") continue
            if (message.error !== undefined) throw new Error(message.error)
            return true
        }
        return false
    }

    private startSession(id: string, options: AgentOptions, credentials: TurnCredentials): ManagedSession {
        const ownerId = crypto.randomUUID()
        const state: SessionState = {ownerId, closing: false, stopping: false, options, closeRequests: []}
        const ready = Promise.resolve().then(async () => {
            await this.life.report(id, ownerId)
            const skills = (await this.getCatalog()).skills
            const agent = await this.getCoreAgent(id, options, skills, credentials)
            state.agent = agent
            if (state.closing) this.beginClose(state)
            return agent
        })
        const session: ManagedSession = {
            state,
            ready,
            done: this.runSession(id, ready, state, options, credentials)
                .catch(async error => {
                    await this.replyToCloseRequests(state.closeRequests.splice(0), String(error))
                    throw error
                })
                .finally(async () => {
                    try {
                        await this.life.release?.(id, ownerId)
                    } finally {
                        this.sessions.delete(id)
                    }
                })
                .then(() => this.replyToCloseRequests(state.closeRequests)),
        }

        this.sessions.set(id, session)
        void session.done.catch(error => console.error("会话运行失败", id, error))
        return session
    }

    private async replyToCloseRequests(requests: SessionCloseRequest[], error?: string): Promise<void> {
        await Promise.all(requests.map(async ({replyTo, expiresAt}) => {
            if (expiresAt <= Temporal.Now.instant().epochMilliseconds) return
            await this.store.submit_pending_messages({
                kind: "session-close-result", session: replyTo, expiresAt, error,
            })
        }))
    }

    private async runSession(id: string, ready: Promise<AgentCore>, state: SessionState, options: AgentOptions, credentials: TurnCredentials): Promise<void> {
        let agent = await ready
        while (true) {
            const hasMore = await this.runAgentLifecycle(id, agent, state)
            state.agent = undefined
            if (state.closing || !hasMore) return

            state.stopping = false
            const skills = (await this.getCatalog()).skills
            agent = await this.getCoreAgent(id, options, skills, credentials)
            state.agent = agent
            if (state.closing) this.beginClose(state)
        }
    }

    private async runAgentLifecycle(id: string, agent: AgentCore, state: SessionState): Promise<boolean> {
        let historyWrites = Promise.resolve()
        let unsubscribe: (() => void) | undefined
        unsubscribe = agent.subscribe(event => {
            if (event.type === "message.delta") return
            historyWrites = historyWrites.then(() => this.store.append_history_to_store(id, event))
                .catch(error => console.error("事件写入历史失败", id, event.type, error))
            if (event.type === "context.compaction.result") return
            this.listeners.get(id)?.push(event)
        })
        agent.startHeartbeat(() => this.life.report(id, state.ownerId))
        try {
            return await this.runAgent(id, agent, state)
        } finally {
            try {
                await state.interrupting
                await agent.dispose()
            } finally {
                unsubscribe?.()
                await Promise.all([historyWrites, this.listeners.get(id)?.flush()])
            }
        }
    }

    private async runAgent(id: string, agent: AgentCore, state: SessionState): Promise<boolean> {
        const running = new Set<Promise<void>>()
        const initialWait = new AbortController()
        state.pendingWait = initialWait
        let firstBatch: PendingMessage[]
        try {
            try {
                firstBatch = await this.store.wait_and_recall_pending_messages(id, initialWait.signal)
            } catch (error) {
                if (!initialWait.signal.aborted) throw error
                firstBatch = []
            }
        } finally {
            if (state.pendingWait === initialWait) state.pendingWait = undefined
        }
        if (firstBatch.length === 0) return false

        const dispatch = (batch: PendingMessage[]) => {
            for (const message of batch) {
                if ("kind" in message) {
                    if (message.kind === "session-close" && message.expiresAt > Temporal.Now.instant().epochMilliseconds &&
                        (message.ownerId === undefined || message.ownerId === state.ownerId)) {
                        state.closeRequests.push(message)
                        this.beginClose(state)
                    }
                    continue
                }
                if (state.closing) {
                    void this.store.submit_pending_messages(message)
                        .catch(error => console.error("重新排队输入失败", id, error))
                    continue
                }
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

        while (!idle && !state.closing) {
            const wait = new AbortController()
            state.pendingWait = wait
            let batch: PendingMessage[]
            try {
                try {
                    batch = await this.store.wait_and_recall_pending_messages(id, wait.signal)
                } catch (error) {
                    if (!wait.signal.aborted) throw error
                    batch = []
                }
            } finally {
                if (state.pendingWait === wait) state.pendingWait = undefined
            }
            if (batch.length > 0) {
                if (idle || state.stopping) {
                    await Promise.all(batch.map(message => this.store.submit_pending_messages(message)))
                } else {
                    dispatch(batch)
                }
            }
        }

        await idleDone
        await Promise.all([...running])
        await agent.waitForEnd().catch(error => console.error("等待会话结束失败", id, error))
        state.stopping = true
        const finalBatch = await this.store.recall_pending_messages(id)
        let hasMore = false
        for (const message of finalBatch) {
            if ("kind" in message) {
                if (message.kind === "session-close" && message.expiresAt > Temporal.Now.instant().epochMilliseconds &&
                    (message.ownerId === undefined || message.ownerId === state.ownerId)) {
                    state.closeRequests.push(message)
                    this.beginClose(state)
                }
                continue
            }
            await this.store.submit_pending_messages(message)
            hasMore = true
        }
        return hasMore
    }
}
