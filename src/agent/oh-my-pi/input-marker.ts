import type {AgentMessage, AgentContext} from "@oh-my-pi/pi-agent-core"
import {idWorker} from "../../id-worker.ts"

const MARKER_PREFIX = "\u2063agent-core-input:"
const MARKER_PATTERN = /\u2063agent-core-input:([a-zA-Z]+)\u2063$/

export function associateInput(
    renderedText: string, originalText: string, originals: Map<string, string>,
): {id: string; prompt: string} {
    const id = idWorker.intEncoder.encode52(idWorker.nextID())
    originals.set(id, originalText)
    return {id, prompt: `${renderedText}${MARKER_PREFIX}${id}\u2063`}
}

export function extractInputMarker(text: string): {id: string; text: string} | undefined {
    const match = MARKER_PATTERN.exec(text)
    if (!match || match[1] === undefined) return undefined
    return {id: match[1], text: text.slice(0, match.index)}
}

export function stripInputMarker(text: string): string {
    return extractInputMarker(text)?.text ?? text
}

function stripUserMessageMarker(message: AgentMessage): AgentMessage {
    if (message.role !== "user") return message
    const content = typeof message.content === "string"
        ? stripInputMarker(message.content)
        : message.content.map(part => part.type === "text" ? {...part, text: stripInputMarker(part.text)} : part)
    return {...message, content}
}

export function stripInputMarkersFromContext(context: AgentContext): void {
    context.messages = context.messages.map(stripUserMessageMarker)
}
