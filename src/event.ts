export type JsonValue =
    | null | boolean | number | string
    | JsonValue[]
    | { [key: string]: JsonValue }

export type Outcome = "succeeded" | "failed" | "cancelled" | "unknown"
type EventError = { code?: string; message: string }

export const AgentSdk = {
    OhMyPi: "oh-my-pi",
} as const

export type AgentSdk = typeof AgentSdk[keyof typeof AgentSdk]

type MessageHeader = {
    messageId: string
    role: "user" | "assistant" | "system"
}

type MessageEndedPayload =
    | {messageId: string; role: "user"; content?: MessagePart[]; originalText?: string}
    | {messageId: string; role: "assistant"; content?: MessagePart[]; usage?: MessageUsage}
    | {messageId: string; role: "system"; content?: MessagePart[]}

export type MessageUsage = {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    totalTokens: number
    contextTokens?: number
    orchestration?: { input?: number; cacheRead?: number; output?: number }
    premiumRequests?: number
    reasoningTokens?: number
    cttl?: { ephemeral5m?: number; ephemeral1h?: number }
    server?: { webSearch?: number; webFetch?: number }
    credits?: { cost?: number; committedCost?: number; acuCost?: number }
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }
}

export type MessagePart = { partIndex: number } & (
    | { kind: "text" | "thinking_summary"; text: string }
    | { kind: "image"; data: string; mimeType: string }
    | { kind: "tool_call"; toolCallId: string }
)

type Compaction = { compactionId: string; trigger: "automatic" | "manual"; strategy?: string }

type RunEvent<Payload> = { runId: string; payload: Payload }
type CompactionEvent<Payload> = { runId?: string; payload: Compaction & Payload }

type EventFields = {
    "run.started": RunEvent<null>
    "run.paused": RunEvent<{ yielded: boolean; awaiting: boolean }>
    "run.resumed": RunEvent<null>
    "run.ended": RunEvent<{ status: Outcome; error?: EventError }>
    "turn.started": RunEvent<{ turnId: string }>
    "turn.ended": RunEvent<{ turnId: string; status: Outcome }>
    "message.started": RunEvent<MessageHeader>
    "message.delta": RunEvent<{
        messageId: string
        partIndex: number
        kind: "text" | "thinking_summary"
        delta: string
    }>
    "message.ended": RunEvent<MessageEndedPayload>
    "tool.call.ready": RunEvent<{ toolCallId: string; messageId: string; toolName: string; args?: JsonValue }>
    "tool.execution.started": RunEvent<{ toolCallId: string; toolName: string }>
    "tool.execution.updated": RunEvent<{ toolCallId: string; snapshot: JsonValue }>
    "tool.execution.ended": RunEvent<{
        toolCallId: string
        status: Outcome
        result?: JsonValue
        error?: EventError
    }>
    "retry.started": RunEvent<{ attempt: number; maxAttempts: number; delayMs: number; error: EventError }>
    "retry.ended": RunEvent<{ attempt: number; success: boolean; error?: EventError }>
    "context.compaction.started": CompactionEvent<{ reason?: string }>
    "context.compaction.ended": CompactionEvent<{
        status: Outcome | "skipped"
        willRetry?: boolean
        tokensBefore?: number
        usage?: MessageUsage
        error?: EventError
    }>
    "context.compaction.result": CompactionEvent<{
        sdk: AgentSdk
        summary?: string
        shortSummary?: string
        tokensBefore?: number
        entries?: JsonValue[]
    }>
}

type EventEnvelope = {
    id: string
    sessionId: string
    turnId?: string
    seq: number
    timestamp: number
}

export type AgentEventData = {
    [Type in keyof EventFields]: { type: Type } & EventFields[Type]
}[keyof EventFields]

export type AgentEvent = EventEnvelope & AgentEventData

export type AgentEventDelivery = Exclude<AgentEvent, { type: "context.compaction.result" }>
