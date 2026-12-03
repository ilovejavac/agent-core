import type {MCPManager} from "@oh-my-pi/pi-coding-agent/mcp/manager"
import type {AgentSession} from "@oh-my-pi/pi-coding-agent/session/agent-session"
import {USER_INTERRUPT_LABEL} from "@oh-my-pi/pi-coding-agent/session/messages"
import {createAgentSession} from "@oh-my-pi/pi-coding-agent/sdk"
import type {AgentEvent, AgentOptions, AgentSkill, TurnCredentials, UserInput, UserOperation} from "../../model.ts"
import {AbstractAgent, type AgentCore} from "../core.ts"
import {applyTurnConfig} from "./config.ts"
import {toEvents} from "./events.ts"
import {captureCompaction} from "./history.ts"
import {applyMcpConfig} from "./mcp.ts"
import {createOhMyPiSessionManager} from "./session.ts"
import {createOhMyPiSettings} from "./settings.ts"
import {toOhMyPiSkill} from "./skill.ts"

export async function CreateOhMyPiAgent(
    id: string, options: AgentOptions, skills: readonly AgentSkill[], credentials: TurnCredentials,
    history: readonly AgentEvent[] = [],
): Promise<AgentCore> {
    const {session} = await createAgentSession({
        cwd: options.cwd,
        settings: createOhMyPiSettings(),
        sessionManager: createOhMyPiSessionManager(options.cwd, history),
        enableMCP: false,
        skills: skills.map(toOhMyPiSkill),
    })
    try {
        await applyTurnConfig(session, options.setting, credentials)
        const {mcpManager} = await applyMcpConfig(session, options.mcpJsonPath ?? "")
        return new OhMyPiAgent(id, session, mcpManager, skills)
    } catch (error) {
        await session.dispose().catch(() => undefined)
        throw error
    }
}

class OhMyPiAgent extends AbstractAgent {
    private readonly events: ReturnType<typeof toEvents>
    private readonly listeners = new Set<(event: AgentEvent) => void>()
    private unsubscribeCore?: () => void

    constructor(
        id: string,
        private readonly core: AgentSession,
        private readonly mcpManager: MCPManager | undefined,
        skills: readonly AgentSkill[],
    ) {
        super(id, skills)
        this.events = toEvents(id, rewriteOnly => captureCompaction(core.sessionManager, rewriteOnly))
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
        return this.core.waitForIdle()
    }

    protected override async doDispose(): Promise<void> {
        try {
            await this.core.dispose()
            this.publishEvents(this.events.dispose())
        } finally {
            this.unsubscribeCore?.()
            this.unsubscribeCore = undefined
            this.listeners.clear()
            await this.mcpManager?.disconnectAll()
        }
    }

    protected override async sendUserInput(text: string, mode: "steer" | "followup"): Promise<void> {
        await this.core.prompt(text, {
            streamingBehavior: mode === "followup" ? "followUp" : "steer",
            throwOnDrop: true,
        })
    }

    protected override async handleControlInput(input: Exclude<UserOperation, UserInput>): Promise<void> {
        switch (input.kind) {
            case "user-interrupt":
                await this.core.abort({reason: USER_INTERRUPT_LABEL})
                return

            case "user-compact":
                await this.core.compact()
                return

            case "user-resume":
                await this.core.resume()
                return
        }
    }
}
