import type {AssistantMessage, ImageContent, TextContent, ToolResultMessage} from "@oh-my-pi/pi-ai"
import {getContextNotes} from "@oh-my-pi/pi-coding-agent/session/context-notes"
import {createCustomMessage, isUserAuthoredMessage} from "@oh-my-pi/pi-coding-agent/session/messages"
import {getLatestCompactionEntry, getOpenAiRemoteCompactionPayload} from "@oh-my-pi/pi-coding-agent/session/session-context"
import type {SessionEntry} from "@oh-my-pi/pi-coding-agent/session/session-entries"
import type {SessionManager} from "@oh-my-pi/pi-coding-agent/session/session-manager"
import {AgentSdk, type AgentEvent, type JsonValue, type Outcome} from "../../event.ts"
import {isDsmlLeakNudge, neutralDsmlNudge} from "./dsml-nudge.ts"
import {stripInputMarker} from "./input-marker.ts"
import {repairToolArguments} from "./tool-argument-repair.ts"

type ToolResultEvent = Extract<AgentEvent, {type: "tool.execution.ended"}>
type ToolReady = Extract<AgentEvent, {type: "tool.call.ready"}>["payload"]

function isObject(value: unknown): value is Record<string, JsonValue> {
    return value != null && typeof value === "object" && !Array.isArray(value)
}

function toolKey(event: AgentEvent, toolCallId: string): string {
    return JSON.stringify([event.runId, event.turnId, toolCallId])
}

function restoreToolResult(
    toolCallId: string, toolName: string, timestamp: number, event?: ToolResultEvent,
): ToolResultMessage {
    const result = event?.payload.result
    const content: (TextContent | ImageContent)[] = []
    if (isObject(result) && Array.isArray(result.content)) {
        for (const part of result.content) {
            if (!isObject(part)) continue
            if (part.type === "text" && typeof part.text === "string") {
                content.push({type: "text", text: part.text})
            } else if (part.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
                content.push({type: "image", data: part.data, mimeType: part.mimeType})
            }
        }
    } else if (result !== undefined) {
        content.push({type: "text", text: typeof result === "string" ? result : JSON.stringify(result)})
    }
    if (content.length === 0) {
        const text = event?.payload.error?.message ?? (event ? "" : "No result was recorded for this tool call.")
        content.push({type: "text", text})
    }
    return {
        role: "toolResult", toolCallId, toolName, content,
        isError: event?.payload.status !== "succeeded",
        timestamp: event?.timestamp ?? timestamp,
    }
}

function isRolloverRequest(entry: SessionEntry): boolean {
    if (entry.type === "message") return isUserAuthoredMessage(entry.message)
    if (entry.type !== "custom_message") return false
    if (entry.customType === "irc:incoming" && isObject(entry.details) && entry.details.fromParent === true) return true
    const {customType, content, display, details, timestamp, attribution, excludeFromContext} = entry
    return isUserAuthoredMessage(createCustomMessage(customType, content, display, details, timestamp, attribution, excludeFromContext))
}

export function captureCompaction(sessionManager: SessionManager, rewriteOnly = false): SessionEntry[] | undefined {
    const branch = sessionManager.getBranch()
    const resetIndex = branch.findLastIndex(entry => entry.type === "reset_boundary")
    const compaction = getLatestCompactionEntry(resetIndex === -1 ? branch : branch.slice(resetIndex + 1))
    if (!compaction && !rewriteOnly) return undefined

    let start = resetIndex + 1
    let replayThrough = -1
    let request: SessionEntry | undefined
    if (compaction) {
        const compactionIndex = branch.indexOf(compaction)
        const remote = getOpenAiRemoteCompactionPayload(compaction)
        const firstKept = branch.findIndex((entry, index) => index > resetIndex && entry.id === compaction.firstKeptEntryId)
        if (remote || compaction.firstKeptEntryId === "") {
            replayThrough = branch.findIndex((entry, index) => index > resetIndex && entry.id === compaction.providerReplayThroughEntryId)
        }
        start = !remote && firstKept >= 0 ? firstKept : compactionIndex
        if (replayThrough >= 0) start = replayThrough + 1
        if (isObject(compaction.details) && compaction.details.kind === "experimental-context-rollover") {
            request = branch.findLast((entry, index) => index > resetIndex && index < compactionIndex && isRolloverRequest(entry))
        }
    }
    const notesId = getContextNotes(branch)?.entryId
    const modeId = branch.findLast(entry => entry.type === "mode_change")?.id

    const entries: SessionEntry[] = []
    let parentId: string | null = null
    for (const [index, entry] of branch.entries()) {
        const {id, timestamp} = entry
        if (index === replayThrough && id !== notesId && entry !== request) {
            entries.push({type: "custom", customType: "agent-core.replay-boundary", id, parentId, timestamp})
        } else if (id === notesId || id === modeId || entry.type === "ttsr_injection" || entry === request || entry === compaction ||
            (index >= start && entry.type !== "compaction")) {
            entries.push({...entry, parentId, activeLeafId: undefined})
        } else {
            continue
        }
        parentId = id
    }
    return structuredClone(entries).map(entry => {
        if (entry.type !== "message" || entry.message.role !== "user") return entry
        const {message} = entry
        return {
            ...entry,
            message: {
                ...message,
                content: typeof message.content === "string"
                    ? stripInputMarker(message.content)
                    : message.content.map(part => part.type === "text" ? {...part, text: stripInputMarker(part.text)} : part),
            },
        }
    })
}

function compactionEntries(event: {type: string; sdk?: AgentSdk; payload: unknown}): SessionEntry[] | undefined {
    const {type, payload} = event
    if (!payload || typeof payload !== "object" || !("entries" in payload) || !Array.isArray(payload.entries)) return undefined
    if (type !== "context.compaction.result" &&
        !(type === "context.compaction.ended" && "status" in payload && payload.status === "succeeded")) return undefined
    switch ("sdk" in payload ? payload.sdk : event.sdk) {
        case undefined:
        case AgentSdk.OhMyPi:
            return payload.entries as SessionEntry[]
    }
}

export function restoreHistory(sessionManager: SessionManager, history: readonly AgentEvent[]): void {
    const pendingCalls = new Map<string, string>()
    let checkpointIndex = -1
    for (let index = history.length - 1; index >= 0; index--) {
        const event = history[index]
        const entries = event && compactionEntries(event)
        if (!entries) continue
        checkpointIndex = index
        for (const entry of structuredClone(entries)) {
            sessionManager.ingestReplicatedEntry(entry)
            if (entry.type !== "message") continue
            if (entry.message.role === "assistant") {
                for (const part of entry.message.content) {
                    if (part.type === "toolCall") pendingCalls.set(part.id, part.name)
                }
            } else if (entry.message.role === "toolResult") {
                pendingCalls.delete(entry.message.toolCallId)
            }
        }
        break
    }
    const tail = history.slice(checkpointIndex + 1)
    const calls = new Map<string, Map<string, ToolReady>>()
    const results = new Map<string, ToolResultEvent>()
    const turns = new Map<string, Outcome>()
    for (const event of tail) {
        switch (event.type) {
            case "tool.call.ready": {
                const {messageId, toolCallId} = event.payload
                const messageCalls = calls.get(messageId) ?? new Map<string, ToolReady>()
                messageCalls.set(toolCallId, event.payload)
                calls.set(messageId, messageCalls)
                break
            }
            case "tool.execution.ended":
                results.set(toolKey(event, event.payload.toolCallId), event)
                break
            case "turn.ended":
                turns.set(event.payload.turnId, event.payload.status)
                break
        }
    }

    for (const event of tail) {
        if (event.type === "tool.execution.ended") {
            const {toolCallId} = event.payload
            const toolName = pendingCalls.get(toolCallId)
            if (toolName !== undefined) {
                sessionManager.appendMessage(restoreToolResult(toolCallId, toolName, event.timestamp, event))
                pendingCalls.delete(toolCallId)
            }
        }
        if (event.type !== "message.ended" || event.payload.content === undefined) continue
        const {role, messageId} = event.payload
        const content: AssistantMessage["content"] = []
        const toolResults: ToolResultMessage[] = []
        for (const part of [...event.payload.content].sort((left, right) => left.partIndex - right.partIndex)) {
            if (part.kind === "text") content.push({type: "text", text: part.text})
            if (part.kind === "image") content.push({type: "image", data: part.data, mimeType: part.mimeType})
            if (role !== "assistant") continue
            if (part.kind === "thinking_summary") {
                content.push({type: "thinking", thinking: part.text, summary: true})
            }
            if (part.kind === "tool_call") {
                const {toolCallId} = part
                const call = calls.get(messageId)?.get(toolCallId)
                if (!call) continue
                const {toolName, args} = call
                const repairedArgs = repairToolArguments(args)
                content.push({type: "toolCall", id: toolCallId, name: toolName,
                    arguments: (repairedArgs ?? (isObject(args) ? args : {})) as Record<string, unknown>})
                const result = results.get(toolKey(event, toolCallId))
                toolResults.push(restoreToolResult(toolCallId, toolName, event.timestamp, result))
            }
        }

        const {timestamp} = event
        if (role !== "assistant") {
            sessionManager.appendMessage({
                role: role === "system" ? "developer" : "user",
                content: content.filter(part => part.type === "image" || part.type === "text")
                    .map(part => role === "system" && part.type === "text" && isDsmlLeakNudge(part.text)
                        ? {...part, text: neutralDsmlNudge()} : part),
                timestamp,
            })
            continue
        }

        const status = event.turnId === undefined ? undefined : turns.get(event.turnId)
        if (content.length === 0 && status !== "failed" && status !== "cancelled") continue
        sessionManager.appendMessage({
            role, content, timestamp,
            api: "openai-completions", provider: "agent-core-history", model: "<synthetic>",
            usage: {
                input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
                cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
            },
            stopReason: status === "failed" ? "error" : status === "cancelled" ? "aborted"
                : toolResults.length > 0 ? "toolUse" : "stop",
        })
        for (const result of toolResults) sessionManager.appendMessage(result)
    }
}
