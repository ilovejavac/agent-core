import {readFile} from "node:fs/promises"
import type {SourceMeta} from "@oh-my-pi/pi-coding-agent/capability/types"
import {MCPManager} from "@oh-my-pi/pi-coding-agent/mcp/manager"
import type {MCPServerConfig} from "@oh-my-pi/pi-coding-agent/mcp/types"
import type {AgentSession} from "@oh-my-pi/pi-coding-agent/session/agent-session"
import {resolveConfigPath} from "../config-path.ts"

interface CustomMcpFile {
    mcpServers: Record<string, MCPServerConfig>
}

export async function applyMcpConfig(
    session: AgentSession,
    mcpJsonPath: string,
    agentDir?: string,
): Promise<{mcpManager?: MCPManager}> {
    if (mcpJsonPath.length === 0) return {}

    const cwd = session.sessionManager.getCwd()
    const absPath = await resolveConfigPath(mcpJsonPath, {agentDir, cwd})
    const raw = await readFile(absPath, "utf8")
    const parsed = JSON.parse(raw) as CustomMcpFile | null
    const servers = parsed?.mcpServers
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
        throw new Error(`Invalid MCP config: expected an mcpServers object in ${absPath}`)
    }

    const source: SourceMeta = {provider: "custom", providerName: "Custom MCP config", path: absPath, level: "project"}
    const sources = Object.fromEntries(Object.keys(servers).map(name => [name, source]))
    const mcpManager = new MCPManager(cwd)
    mcpManager.setAuthStorage(session.modelRegistry.authStorage)
    try {
        await mcpManager.connectServers(servers, sources)
        mcpManager.setOnToolsChanged(tools => session.refreshMCPTools(tools))
        await session.refreshMCPTools(mcpManager.getTools())
        return {mcpManager}
    } catch (error) {
        await mcpManager.disconnectAll().catch(() => undefined)
        throw error
    }
}
