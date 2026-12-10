import {randomUUID} from "node:crypto"
import {
    DEFAULT_LOCK_TIMEOUT_MS,
    SessionLockTimeoutError,
    SubmissionError,
    createMemorySessionLock,
    isManagedAgentLife,
    isManagedSessionStore,
    type HistoryStore,
    type SessionLock,
} from "./agent"
import {createSkillIndex, skillIndexKey} from "./agent/skills.ts"
import type {AgentEventDelivery} from "./event.ts"
import type {
    ActivitySession,
    AgentEventListener,
    AgentLife,
    AgentOptions,
    AgentSkill,
    SkillCatalog,
    Submission,
    SubmitRequest,
    SubmitResult,
    TitleResult,
    TurnCredentials,
    UserOperation,
} from "./model.ts"
import {ListenerRegistry} from "./session-manager/listener-registry.ts"
import {closeRemoteSession, replyToCloseRequests} from "./session-manager/remote-close.ts"
import {
    finalizeOwnership,
    runSession,
    type SessionLifecycleDeps,
} from "./session-manager/session-lifecycle.ts"
import {
    acquireSubmitLock,
    enqueueForExistingOwner,
    enqueueForNewOwner,
} from "./session-manager/submit-helpers.ts"
import {
    beginClose,
    extractTitleInput,
    validateSessionId,
    waitForPromiseWithTimeout,
    type CoreAgentFactory,
    type ManagedSession,
    type SessionManagerOptions,
    type SessionState,
    type TitleGenerator,
} from "./session-manager/types.ts"

export type {SessionManagerOptions, TitleGenerator}

export class SessionManager {
    private readonly sessions = new Map<string, ManagedSession>()
    private readonly listeners = new ListenerRegistry()
    private readonly store: HistoryStore
    private readonly life: AgentLife
    private readonly getCoreAgent: CoreAgentFactory
    private readonly getCatalog: (cwd?: string) => Promise<SkillCatalog>
    private readonly lock: SessionLock
    private readonly lockTimeoutMs: number
    private readonly titleGenerator?: TitleGenerator
    private readonly lifecycleDeps: SessionLifecycleDeps

    constructor(
        store: HistoryStore,
        life: AgentLife,
        getCoreAgent: CoreAgentFactory,
        catalog: Promise<SkillCatalog> | ((cwd?: string) => Promise<SkillCatalog>) =
            Promise.resolve({skills: [], warnings: []}),
        options?: SessionManagerOptions,
    ) {
        this.store = store
        this.life = life
        this.getCoreAgent = getCoreAgent
        this.getCatalog = typeof catalog === "function" ? catalog : () => catalog
        this.lock = options?.lock ?? createMemorySessionLock()
        const timeoutMs = options?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
        if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
            throw new RangeError(`Invalid lockTimeoutMs: ${timeoutMs}`)
        }
        this.lockTimeoutMs = timeoutMs
        this.titleGenerator = options?.titleGenerator
        this.lifecycleDeps = {
            store: this.store,
            life: this.life,
            lock: this.lock,
            listeners: this.listeners,
            getCatalog: this.getCatalog,
            getCoreAgent: this.getCoreAgent,
            onSessionRemoved: (id, state) => {
                if (this.sessions.get(id)?.state === state) {
                    this.sessions.delete(id)
                }
            },
        }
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

    async loadHistory(id: string): Promise<AgentEventDelivery[]> {
        validateSessionId(id)
        const events = await this.store.load_history_from_store(id)
        const delivery: AgentEventDelivery[] = []
        for (const event of events) {
            if (event.type === "context.compaction.result") continue
            if (event.type === "context.compaction.ended" && event.payload && "entries" in event.payload) {
                const {entries: _entries, ...payload} = event.payload as typeof event.payload & {entries?: unknown}
                delivery.push({...event, payload})
                continue
            }
            delivery.push(event)
        }
        return delivery
    }

    async loadPending(id: string): Promise<Submission[]> {
        validateSessionId(id)
        if (!isManagedSessionStore(this.store)) return []
        const alive = await this.life.alive(id)
        const localSession = this.sessions.get(id)
        const activeLocal = localSession && !this.isLocalSessionStale(localSession, alive)
            ? localSession
            : undefined

        let activeGeneration: string | null | undefined
        if (typeof alive === "string") {
            activeGeneration = alive
        } else if (activeLocal) {
            activeGeneration = activeLocal.state.ownerId
        } else if (!alive) {
            activeGeneration = null
        } else {
            activeGeneration = undefined
        }
        return this.store.peekPending(id, activeGeneration)
    }

    bindListener(id: string, listener: AgentEventListener): () => void {
        validateSessionId(id)
        return this.listeners.bind(id, listener)
    }

    async submit(request: SubmitRequest): Promise<SubmitResult> {
        const {credentials, title, ...submission} = request
        validateSessionId(submission.session)
        await this.enqueueSubmission(submission, credentials)
        return this.buildSubmitResult(title, submission.operation, submission.options, credentials)
    }

    private async enqueueSubmission(submission: Submission, credentials: TurnCredentials): Promise<void> {
        const {session: id, options} = submission
        const deadline = performance.now() + this.lockTimeoutMs

        while (true) {
            const remainingMs = Math.max(0, deadline - performance.now())
            const lease = await acquireSubmitLock(this.lock, id, remainingMs, this.lockTimeoutMs)
            let released = false
            const releaseLease = async () => {
                if (released) return
                released = true
                try {
                    await lease.release()
                } catch (error) {
                    // Never mask a successful durable enqueue or an earlier SubmissionError
                    // if releasing the lock fails (e.g., lost network response after unlock).
                    console.error("释放会话锁失败", id, error)
                }
            }

            try {
                let alive: boolean | string
                try {
                    alive = await this.life.alive(id)
                } catch (error) {
                    throw new SubmissionError(
                        id,
                        "lock-error",
                        `Message was not submitted: failed to inspect active owner for session "${id}"`,
                        {cause: error},
                    )
                }

                let localSession = this.sessions.get(id)
                if (localSession && this.isLocalSessionStale(localSession, alive)) {
                    this.evictStaleLocalSession(id, localSession)
                    localSession = undefined
                }

                if (localSession?.state.closing) {
                    await releaseLease()
                    const waitMs = Math.max(0, deadline - performance.now())
                    const completed = await waitForPromiseWithTimeout(localSession.released, waitMs)
                    if (!completed) {
                        throw new SubmissionError(
                            id,
                            "lock-timeout",
                            `Message was not submitted: timed out waiting for closing session "${id}" to finish`,
                            {cause: new SessionLockTimeoutError(id, this.lockTimeoutMs)},
                        )
                    }
                    continue
                }

                if (localSession) {
                    try {
                        await enqueueForExistingOwner(this.store, id, submission, {
                            generation: localSession.state.ownerId,
                            fencingToken: localSession.state.fencingToken,
                        })
                        return
                    } catch (error) {
                        if (error instanceof SubmissionError && error.reason === "stale-fencing-token") {
                            this.evictStaleLocalSession(id, localSession)
                            localSession = undefined
                        } else {
                            throw error
                        }
                    }
                }

                if (alive) {
                    await enqueueForExistingOwner(this.store, id, submission, {
                        generation: typeof alive === "string" ? alive : undefined,
                    })
                    return
                }

                const ownerId = randomUUID()
                const fencingToken = lease.fencingToken
                await enqueueForNewOwner(this.store, id, submission, ownerId, fencingToken)

                // Durable enqueue succeeded. From this point onward, startup failures
                // must surface via the existing failure-reporting path and must NOT
                // report the accepted submission as unsubmitted.
                try {
                    if (isManagedAgentLife(this.life)) {
                        await this.life.report(id, ownerId, fencingToken)
                    } else {
                        await this.life.report(id, ownerId)
                    }
                } catch (error) {
                    console.error("会话运行失败", id, error)
                    await this.life.release?.(id, ownerId).catch(() => undefined)
                    return
                }

                this.startSession(id, ownerId, fencingToken, options, credentials)
                return
            } finally {
                await releaseLease()
            }
        }
    }

    private buildSubmitResult(
        shouldGenerateTitle: boolean | undefined,
        operation: UserOperation,
        options: AgentOptions,
        credentials: TurnCredentials,
    ): SubmitResult {
        if (shouldGenerateTitle !== true) return {}
        const input = extractTitleInput(operation)
        if (!input) return {}
        return {
            title: this.startTitleGeneration(input, options, credentials),
        }
    }

    private startTitleGeneration(
        input: string,
        options: AgentOptions,
        credentials: TurnCredentials,
    ): Promise<TitleResult> {
        const generator = this.titleGenerator
        if (!generator) {
            return Promise.resolve({error: new Error("未配置标题生成器")})
        }
        return Promise.resolve()
            .then(() => generator(input, options, credentials))
            .then(
                result => result,
                (error): TitleResult => ({
                    error: error instanceof Error ? error : new Error(String(error ?? "标题生成失败")),
                }),
            )
    }

    async close(id: string): Promise<void> {
        validateSessionId(id)
        const owner = await this.life.alive(id)
        let session = this.sessions.get(id)
        if (session && (session.state.staleFenced || session.state.released)) {
            this.evictStaleLocalSession(id, session)
            session = undefined
        }
        if (session && typeof owner === "string" && owner !== session.state.ownerId) {
            this.evictStaleLocalSession(id, session)
            beginClose(session.state)
            await closeRemoteSession(this.store, this.life, id, owner)
            return
        }
        if (!session) {
            if (owner) await closeRemoteSession(this.store, this.life, id, owner)
            return
        }

        beginClose(session.state)
        await session.done
    }

    private isLocalSessionStale(localSession: ManagedSession, alive: boolean | string): boolean {
        if (localSession.state.staleFenced || localSession.state.released) return true
        if (typeof alive === "string" && alive !== localSession.state.ownerId) return true
        if (alive === false && (isManagedAgentLife(this.life) || this.life.release !== undefined)) {
            return true
        }
        return false
    }

    private evictStaleLocalSession(id: string, localSession: ManagedSession): void {
        localSession.state.staleFenced = true
        localSession.state.pendingWait?.abort()
        if (this.sessions.get(id) === localSession) {
            this.sessions.delete(id)
        }
    }

    private startSession(
        id: string,
        ownerId: string,
        fencingToken: number,
        options: AgentOptions,
        credentials: TurnCredentials,
    ): ManagedSession {
        const state: SessionState = {
            ownerId,
            fencingToken,
            closing: false,
            stopping: false,
            released: false,
            staleFenced: false,
            options,
            closeRequests: [],
            listenerFlushes: [],
        }
        const ready = Promise.resolve().then(async () => {
            const skills = (await this.getCatalog(options.cwd)).skills
            const agent = await this.getCoreAgent(id, options, skills, credentials)
            state.agent = agent
            if (state.closing) beginClose(state)
            return agent
        })
        const releasedDeferred = Promise.withResolvers<void>()
        const done = (async () => {
            let runError: unknown
            let failed = false
            try {
                await runSession(this.lifecycleDeps, id, ready, state, options, credentials)
            } catch (error) {
                failed = true
                runError = error
            } finally {
                try {
                    await finalizeOwnership(this.lifecycleDeps, id, state)
                } finally {
                    releasedDeferred.resolve()
                }
            }

            // Drain live listener delivery in the background AFTER ownership, lock, and close
            // replies settle so a slow or hung listener callback can never block submit() or close().
            void Promise.allSettled(state.listenerFlushes.splice(0))

            if (failed) {
                await replyToCloseRequests(this.store, state.closeRequests.splice(0), String(runError))
                throw runError
            }
            await replyToCloseRequests(this.store, state.closeRequests.splice(0))
        })()

        const session: ManagedSession = {state, ready, released: releasedDeferred.promise, done}
        this.sessions.set(id, session)
        void session.done.catch(error => console.error("会话运行失败", id, error))
        return session
    }
}
