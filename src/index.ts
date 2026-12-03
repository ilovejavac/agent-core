import type {AgentLife, SkillAllowList, SkillCatalog} from './model.ts'
import type {HistoryStore} from './agent'
import {createFileBasedHistoryAppendLoader, createMemoryAgentLife, createMemoryPendingStore} from './agent'
import {CreateOhMyPiAgent} from './agent/oh-my-pi'
import {loadSkills} from './agent/skills.ts'
import {SessionManager} from './session-manager.ts'

export * from './model'
export * from './event'
export type {HistoryStore, PendingMessage} from './agent/index'
export {type AgentCore} from './agent/core'

type ManagerOptions = {
    skill?: {
        skillsPath: string
        allowSkills?: SkillAllowList
    }
}

class ManagerBuilder {
    private historyStore?: HistoryStore
    private agentLife: AgentLife
    private managerOptions: ManagerOptions = {}
    private readonly dir?: string

    constructor(
        dir?: string,
        historyStore?: HistoryStore,
        agentLife: AgentLife = createMemoryAgentLife(),
    ) {
        this.dir = dir
        this.historyStore = historyStore
        this.agentLife = agentLife
    }

    store(store: HistoryStore): this {
        this.historyStore = store
        return this
    }

    life(life: AgentLife): this {
        this.agentLife = life
        return this
    }

    skill(skill?: ManagerOptions["skill"]): this {
        this.managerOptions = {...this.managerOptions, skill}
        return this
    }

    build(): SessionManager {
        if (!this.historyStore) {
            if (!this.dir) {
                throw new Error('A directory is required when no custom HistoryStore is configured')
            }
            this.historyStore = {
                ...createFileBasedHistoryAppendLoader(this.dir),
                ...createMemoryPendingStore(),
            }
        }
        return buildManager(this.historyStore, this.agentLife, this.managerOptions)
    }
}

export const createManagerBuilder = (dir?: string): ManagerBuilder => new ManagerBuilder(dir)

function buildManager(store: HistoryStore, life: AgentLife, options?: ManagerOptions): SessionManager {
    const catalogPromise = options?.skill
        ? loadSkills(options.skill)
        : Promise.resolve<SkillCatalog>({skills: [], warnings: []})
    void catalogPromise.catch(() => undefined)
    return new SessionManager(store, life, async (id, options, skills, credentials) => {
        const history = await store.load_history_from_store(id)
        return CreateOhMyPiAgent(id, options, skills, credentials, history)
    }, catalogPromise)
}
