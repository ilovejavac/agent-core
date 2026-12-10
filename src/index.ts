import type {SkillAllowList, SkillCatalog} from "./model.ts"
import {
    DEFAULT_LOCK_TIMEOUT_MS,
    PersistenceConflictError,
    SessionLockTimeoutError,
    StaleFencingTokenError,
    SubmissionError,
    assertPersistence,
    createAgentLifeFromPersistence,
    createFilePersistence,
    createMemoryPersistence,
    createMemorySessionLock,
    createSessionStoreFromPersistence,
    isPersistence,
    isSplitPersistenceConfig,
    type Persistence,
    type PersistenceAppendOptions,
    type PersistenceConfig,
    type PersistenceEntry,
    type PersistenceVersion,
    type PersistenceWriteOptions,
    type PersistenceWriteResult,
    type SessionLock,
    type SessionLockAcquireOptions,
    type SessionLockLease,
    type SubmissionFailureReason,
} from "./agent"
import {loadSkills} from "./agent/skills.ts"
import {resolveConfigPath} from "./agent/config-path.ts"
import type {PromptOptions} from "./agent/oh-my-pi/prompt.ts"
import {SessionManager} from "./session-manager.ts"

export * from "./model.ts"
export * from "./event.ts"
export type {
    Persistence,
    PersistenceAppendOptions,
    PersistenceConfig,
    PersistenceEntry,
    PersistenceVersion,
    PersistenceWriteOptions,
    PersistenceWriteResult,
    SessionLock,
    SessionLockAcquireOptions,
    SessionLockLease,
    SessionManager,
    SubmissionFailureReason,
    PromptOptions,
}
export {
    PersistenceConflictError,
    SessionLockTimeoutError,
    StaleFencingTokenError,
    SubmissionError,
}

type SkillOptions = {
    skillsPath?: string
    allowSkills?: SkillAllowList
}

class ManagerBuilder {
    private historyPersistence?: Persistence
    private pendingPersistence?: Persistence
    private lifePersistence?: Persistence
    private sessionLock?: SessionLock
    private lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS
    private skillOptions?: SkillOptions
    private promptOptions?: PromptOptions
    private mcpJsonPath?: string
    private readonly dir?: string

    constructor(dir?: string) {
        this.dir = dir
    }

    /**
     * Configure persistence adapters.
     * Pass one `Persistence` to share across history, pending, and liveness, or
     * pass `{ history?, pending?, life? }` to configure them independently.
     */
    persistence(config: PersistenceConfig): this {
        if (isPersistence(config)) {
            this.historyPersistence = config
            this.pendingPersistence = config
            this.lifePersistence = config
            return this
        }
        if (!isSplitPersistenceConfig(config)) {
            assertPersistence(config, "Persistence")
        }
        if (config.history !== undefined) {
            assertPersistence(config.history, "history Persistence")
            this.historyPersistence = config.history
        }
        if (config.pending !== undefined) {
            assertPersistence(config.pending, "pending Persistence")
            this.pendingPersistence = config.pending
        }
        if (config.life !== undefined) {
            assertPersistence(config.life, "life Persistence")
            this.lifePersistence = config.life
        }
        return this
    }

    /** Configure the per-session lock adapter (defaults to an in-process per-session mutex). */
    lock(lock: SessionLock): this {
        this.sessionLock = lock
        return this
    }

    /** Configure lock-wait timeout in milliseconds for submit() (defaults to 5000ms). */
    lockTimeout(timeoutMs: number): this {
        if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
            throw new RangeError(`Invalid lock timeout: ${timeoutMs}`)
        }
        this.lockTimeoutMs = timeoutMs
        return this
    }

    /** Configure skill catalog loading options. */
    skill(skill?: SkillOptions): this {
        this.skillOptions = skill
        return this
    }

    /** Configure the system prompt, replacing first and appending afterward. */
    prompt(options?: PromptOptions): this {
        this.promptOptions = options
        return this
    }

    /** Configure an MCP JSON file loaded for every session created by the manager. */
    mcp(mcpJsonPath?: string): this {
        this.mcpJsonPath = mcpJsonPath
        return this
    }

    build(): SessionManager {
        let history = this.historyPersistence
        let pending = this.pendingPersistence
        if (!history || !pending) {
            const fallback = this.dir ? createFilePersistence(this.dir) : createMemoryPersistence()
            history ??= fallback
            pending ??= fallback
        }

        const store = createSessionStoreFromPersistence(
            history === pending ? history : {history, pending},
        )
        const life = createAgentLifeFromPersistence(this.lifePersistence ?? createMemoryPersistence())
        const skillOptions = this.skillOptions
        const agentDir = this.dir
        const getCatalog = skillOptions
            ? async (cwd?: string) => loadSkills({
                skillsPath: skillOptions.skillsPath
                    ? await resolveConfigPath(skillOptions.skillsPath, {agentDir, cwd})
                    : skillOptions.skillsPath,
                allowSkills: skillOptions.allowSkills,
            })
            : async (): Promise<SkillCatalog> => ({skills: [], warnings: []})

        return new SessionManager(
            store,
            life,
            async (id, options, skills, credentials) => {
                const [{CreateOhMyPiAgent}, events] = await Promise.all([
                    import("./agent/oh-my-pi/index.ts"),
                    store.load_history_from_store(id),
                ])
                return CreateOhMyPiAgent(
                    id, options, skills, credentials, events, this.promptOptions, this.mcpJsonPath, this.dir,
                )
            },
            getCatalog,
            {
                lock: this.sessionLock ?? createMemorySessionLock(),
                lockTimeoutMs: this.lockTimeoutMs,
                titleGenerator: async (input, options, credentials) => {
                    const {generateOhMyPiTitle} = await import("./agent/oh-my-pi/index.ts")
                    return generateOhMyPiTitle(input, options, credentials, this.promptOptions?.title)
                },
            },
        )
    }
}

export const createManagerBuilder = (dir?: string): ManagerBuilder => new ManagerBuilder(dir)
