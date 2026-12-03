import type {AgentLife, SkillAllowList, SkillCatalog} from './model.ts'
import type {HistoryStore} from './agent'
import {CreateOhMyPiAgent} from './agent/oh-my-pi'
import {loadSkills} from './agent/skills.ts'
import {createMemoryAgentLife, createMemoryHistoryStore} from './agent'
import {SessionManager} from './session-manager.ts'

export * from './model'
export * from './event'
export {SessionManager}
export type {HistoryStore, PendingMessage} from './agent/index'
export {type AgentCore} from './agent/core'
export {
    createMemoryAgentLife,
    createMemoryHistoryStore,
    createMemoryPendingStore,
    createFileBasedHistoryAppendLoader,
} from './agent/store'

export type ManagerOptions = {
    skill?: {
        skillsPath: string
        allowSkills?: SkillAllowList
    }
}

export class ManagerBuilder {
    private historyStore: HistoryStore
    private agentLife: AgentLife
    private managerOptions: ManagerOptions = {}

    constructor(
        historyStore: HistoryStore = createMemoryHistoryStore(),
        agentLife: AgentLife = createMemoryAgentLife(),
    ) {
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
        return buildManager(this.historyStore, this.agentLife, this.managerOptions)
    }
}

export const createManagerBuilder = (): ManagerBuilder => new ManagerBuilder()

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
