import type {ImageContent} from "@oh-my-pi/pi-ai"
import type {MCPManager} from "@oh-my-pi/pi-coding-agent/mcp/manager"
import type {AgentSession} from "@oh-my-pi/pi-coding-agent/session/agent-session"
import {USER_INTERRUPT_LABEL} from "@oh-my-pi/pi-coding-agent/session/messages"
import {
    AgentRegistry,
    createAgentSession,
    type CreateAgentSessionOptions,
} from "@oh-my-pi/pi-coding-agent/sdk"
import type {AgentEvent, AgentOptions, AgentSkill, TurnCredentials, UserInput, UserOperation} from "../../model.ts"
import {AbstractAgent, type AgentCore} from "../core.ts"
import {prepareOhMyPiAttachments} from "./attachment.ts"
import {attachmentRequest, normalizeAttachmentPrompt} from "./attachment-template.ts"
import {applyTurnConfig} from "./config.ts"
import {installDsmlNudgeNeutralizer} from "./dsml-nudge.ts"
import {toEvents} from "./events.ts"
import {captureCompaction} from "./history.ts"
import {associateInput, stripInputMarkersFromContext} from "./input-marker.ts"
import {applyMcpConfig} from "./mcp.ts"
import {renderPromptTemplate} from "./prompt-template.ts"
import {composeSystemPrompt, resolvePromptOptions, type PromptOptions} from "./prompt.ts"
import {createOhMyPiSessionManager} from "./session.ts"
import {createOhMyPiSettings} from "./settings.ts"
import {fillSkillPrompt, toOhMyPiSkill} from "./skill.ts"
import {generateOhMyPiTitle} from "./title.ts"
import {installToolArgumentRepair} from "./tool-argument-repair.ts"

export {generateOhMyPiTitle}

export async function CreateOhMyPiAgent(
    id: string, options: AgentOptions, skills: readonly AgentSkill[], credentials: TurnCredentials,
    history: readonly AgentEvent[] = [],
    promptOptions?: PromptOptions,
    mcpJsonPath = "",
    agentDir?: string,
): Promise<AgentCore> {
    const resolvedPromptOptions = await resolvePromptOptions(promptOptions, options.cwd, agentDir)
    const sessionOptions: CreateAgentSessionOptions & {timedPromotion?: boolean} = {
        cwd: options.cwd,
        settings: createOhMyPiSettings(),
        sessionManager: createOhMyPiSessionManager(options.cwd, history),
        agentRegistry: new AgentRegistry(),
        enableMCP: false,
        timedPromotion: false,
        skills: skills.map(toOhMyPiSkill),
        ...(resolvedPromptOptions ? {
            systemPrompt: (defaultPrompt: string[]) => composeSystemPrompt(defaultPrompt, resolvedPromptOptions),
        } : {}),
    }
    const {session} = await createAgentSession(sessionOptions)
    try {
        await applyTurnConfig(session, options.setting, credentials)
        const {mcpManager} = await applyMcpConfig(session, mcpJsonPath, agentDir)
        return new OhMyPiAgent(id, session, mcpManager, skills, options.cwd)
    } catch (error) {
        await session.dispose().catch(() => undefined)
        throw error
    }
}

class OhMyPiAgent extends AbstractAgent {
    private readonly events: ReturnType<typeof toEvents>
    private readonly listeners = new Set<(event: AgentEvent) => void>()
    private readonly originalTexts = new Map<string, string>()
    private unsubscribeCore?: () => void
    private readonly unsubscribeInputMarkerHook: () => void
    private readonly unsubscribeDsmlNudgeNeutralizer: () => void
    private readonly unsubscribeToolArgumentRepair: () => void

    private readonly core: AgentSession
    private readonly mcpManager: MCPManager | undefined
    private readonly agentSkills: readonly AgentSkill[]
    private readonly cwd: string

    constructor(
        id: string,
        core: AgentSession,
        mcpManager: MCPManager | undefined,
        skills: readonly AgentSkill[],
        cwd: string,
    ) {
        super(id, skills)
        this.core = core
        this.mcpManager = mcpManager
        this.agentSkills = skills
        this.cwd = cwd
        this.events = toEvents(id, rewriteOnly => captureCompaction(core.sessionManager, rewriteOnly), this.originalTexts)
        this.unsubscribeInputMarkerHook = core.agent.addBeforeModelCallHook((_signal, context) => {
            stripInputMarkersFromContext(context)
        })
        this.unsubscribeDsmlNudgeNeutralizer = installDsmlNudgeNeutralizer(core.agent)
        this.unsubscribeToolArgumentRepair = installToolArgumentRepair(core.agent)
    }

    override async handleInput(input: UserOperation, options: AgentOptions): Promise<void> {
        if (input.kind === "user-input") {
            const normalizedPrompt = normalizeAttachmentPrompt(input.prompt, input.attachments)
            const images = await prepareOhMyPiAttachments(input.attachments, {
                cwd: options?.cwd || this.cwd,
                model: this.core.model,
            })
            const request = attachmentRequest(normalizedPrompt) ?? normalizedPrompt
            const renderedText = renderPromptTemplate(normalizedPrompt, [
                template => fillSkillPrompt(template, request, this.agentSkills),
            ])
            await this.dispatchPrompt(renderedText, normalizedPrompt, input.mode ?? "steer", images)
            return
        }
        await super.handleInput(input, options)
    }

    override subscribe(listener: (event: AgentEvent) => void): () => void {
        this.listeners.add(listener)
        this.unsubscribeCore ??= this.core.subscribe(event => this.publishEvents(this.events.convert(event)))
        return () => { this.listeners.delete(listener) }
    }

    private publishEvents(events: AgentEvent[]): void {
        for (const event of events) {
            for (const subscriber of this.listeners) subscriber(event)
        }
    }

    override waitForEnd(): Promise<void> {
        return this.core.waitForRunEnd()
    }

    protected override async doDispose(): Promise<void> {
        try {
            await this.core.dispose()
            this.publishEvents(this.events.dispose())
        } finally {
            this.unsubscribeCore?.()
            this.unsubscribeCore = undefined
            this.unsubscribeInputMarkerHook()
            this.unsubscribeDsmlNudgeNeutralizer()
            this.unsubscribeToolArgumentRepair()
            this.originalTexts.clear()
            this.listeners.clear()
            await this.mcpManager?.disconnectAll()
        }
    }

    protected override async sendUserInput(
        text: string, originalText: string, mode: "steer" | "followup" | "aside",
    ): Promise<void> {
        await this.dispatchPrompt(text, originalText, mode, [])
    }

    private async dispatchPrompt(
        text: string,
        originalText: string,
        mode: "steer" | "followup" | "aside",
        images: ImageContent[],
    ): Promise<void> {
        const {id, prompt} = associateInput(text, originalText, this.originalTexts)
        try {
            if (mode === "steer" && (this.core.isStreaming || this.core.isRunActive)) {
                this.clearPendingContinuations()
            }
            await this.core.prompt(prompt, {
                streamingBehavior: mode === "followup" ? "followUp" : mode,
                throwOnDrop: true,
                expandPromptTemplates: false,
                ...(images.length > 0 ? {images} : {}),
            })
        } catch (error) {
            this.originalTexts.delete(id)
            throw error
        }
    }

    private clearPendingContinuations(): void {
        // Drop results already queued by an earlier backgrounded tool. New
        // foreground tools must not auto-promote (see timedPromotion below) or
        // a later completion can enqueue a fresh wake after this cleanup.
        this.core.asyncJobManager?.cancelAll()
        this.core.asyncJobManager?.evictCompletedJobs()
        this.core.yieldQueue.clear()
    }

    protected override async handleControlInput(input: Exclude<UserOperation, UserInput>): Promise<void> {
        switch (input.kind) {
            case "user-interrupt":
                this.clearPendingContinuations()
                await this.core.abort({reason: USER_INTERRUPT_LABEL})
                return

            case "user-compact":
                await this.core.compact()
                return

            case "user-resume":
                await this.core.resume()
                return

            case "user-setting-override":
                await applyTurnConfig(this.core, input.setting, input.credentials)
                return
        }
    }
}
