import type {AgentOptions, AgentSkill, TitleResult, TurnCredentials, UserInput, UserOperation} from "../model.ts"
import type {AgentEvent} from "../event.ts";
import {createSkillIndex, renderSkillPrompt, skillIndexKey} from "./skills.ts"

export type TitleGenerator = (
    input: string,
    options: AgentOptions,
    credentials: TurnCredentials,
) => Promise<TitleResult>

export interface AgentCore {
    handleInput(input: UserOperation, options: AgentOptions): Promise<void>

    getSkills(): Promise<readonly AgentSkill[]>

    getSkill(name: string, path: string): Promise<AgentSkill | undefined>

    waitForEnd(): Promise<void>

    subscribe(listener: (event: AgentEvent) => void): () => void

    startHeartbeat(report: () => Promise<void>): void

    dispose(): Promise<void>
}

export abstract class AbstractAgent implements AgentCore {
    private heartbeat?: ReturnType<typeof setInterval>
    private reporting?: Promise<void>
    private disposal?: Promise<void>
    private readonly skillIndex: ReadonlyMap<string, AgentSkill>

    protected readonly id: string
    private readonly skills: readonly AgentSkill[]

    protected constructor(id: string, skills: readonly AgentSkill[] = []) {
        this.id = id
        this.skills = skills
        this.skillIndex = createSkillIndex(skills)
    }

    async getSkills(): Promise<readonly AgentSkill[]> {
        return this.skills
    }

    async getSkill(name: string, path: string): Promise<AgentSkill | undefined> {
        return this.skillIndex.get(skillIndexKey(name, path))
    }

    async handleInput(input: UserOperation, _options: AgentOptions): Promise<void> {
        if (input.kind === "user-input") {
            const originalText = input.prompt
            const renderedText = renderSkillPrompt(originalText, this.skills)
            await this.sendUserInput(renderedText, originalText, input?.mode ?? "steer")
            return
        }
        await this.handleControlInput(input)
    }

    startHeartbeat(report: () => Promise<void>): void {
        if (this.heartbeat !== undefined || this.disposal) return

        const tick = () => {
            if (this.reporting) return
            this.reporting = Promise.resolve()
                .then(report)
                .catch(error => console.error("心跳上报失败", this.id, error))
                .finally(() => {
                    this.reporting = undefined
                })
        }

        this.heartbeat = setInterval(tick, 15_000)
        tick()
    }

    dispose(): Promise<void> {
        clearInterval(this.heartbeat)
        return this.disposal ??= this.finishDispose()
    }

    private async finishDispose(): Promise<void> {
        await this.reporting
        await this.doDispose()
    }

    abstract waitForEnd(): Promise<void>

    abstract subscribe(listener: (event: AgentEvent) => void): () => void

    protected abstract sendUserInput(
        text: string, originalText: string, mode: "steer" | "followup" | "aside",
    ): Promise<void>

    protected abstract handleControlInput(input: Exclude<UserOperation, UserInput>): Promise<void>

    protected abstract doDispose(): Promise<void>
}
