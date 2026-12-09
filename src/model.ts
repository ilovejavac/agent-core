import type {AgentEventDelivery} from "./event.ts"

export type {AgentEvent} from "./event.ts"

export type UserAttachment = {
    index: number
    path: string
    detail: string
    mime: string
    name: string
}

export type UserInput = {
    kind: "user-input"

    mode?: 'steer' | 'followup' | 'aside'
    prompt: string

    attachments: UserAttachment[]

    mentions: {
        name: string,
        path: string
    }[]
}

export type UserInterrupt = {
    kind: "user-interrupt"
}

export type UserResume = {
    kind: "user-resume"
}

export type UserCompact = {
    kind: "user-compact"
}

export type UserSettingOverride = {
    kind: "user-setting-override"
    setting: TurnConfig,
    credentials: TurnCredentials
}

export type AgentOptions = {
    cwd: string,
    mcpJsonPath?: string
    setting: TurnConfig
}

export type TurnProtocol =
    | 'openai-responses'
    | 'openai-completions'
    | 'anthropic-messages'
    | 'google-generative-ai'
    | 'azure-openai-responses'

export type TurnInputModality = 'text' | 'image'

export type TurnConfig = {
    revision: number
    protocol: TurnProtocol
    baseurl?: string
    model: string
    contextWindow: number,
    maxTokens: number,
    thinkingLevel: 'none' | 'low' | 'medium' | 'high' | 'xHigh' | 'max' | 'ultra',
    input?: readonly TurnInputModality[]
    reasoning?: boolean
}

export type TurnCredentials = {
    apiKey: string
}

export type SkillAllowEntry = string | Record<string, string>
export type SkillAllowList = SkillAllowEntry | SkillAllowEntry[]

export type AgentSkill = {
    name: string
    description: string
    path: string
    content: string
}

export type SkillWarning = {
    path: string
    message: string
}

export type SkillCatalog = {
    skills: readonly AgentSkill[]
    warnings: readonly SkillWarning[]
}

export type UserOperation = UserInput | UserInterrupt | UserCompact | UserResume | UserSettingOverride

export type Submission = {
    session: string,
    options: AgentOptions,
    operation: UserOperation
}

export type SubmitRequest = Submission & {
    credentials: TurnCredentials
    title?: boolean
}

export type TitleResult = {
    title?: string
    error?: Error
}

export type SubmitResult = {
    title?: Promise<TitleResult>
}

export interface AgentEventListener {
    onEvent(evt: AgentEventDelivery): Promise<void>
}

export type ActivitySession = {
    sessionId: string
    ownerId: string
}

export interface AgentLife {
    alive(id: string): Promise<boolean | string>

    getActiveSessions?(): Promise<ActivitySession[]>

    report(id: string, ownerId: string): Promise<void>

    release?(id: string, ownerId: string): Promise<void>
}
