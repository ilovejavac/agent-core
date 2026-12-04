import {createAgentEventSmoother} from "../buffer.ts"
import type {AgentEventDelivery} from "../event.ts"
import type {AgentEventListener} from "../model.ts"
import type {SessionListener} from "./types.ts"

/**
 * Manages at most one smoothed live event listener per session,
 * preserving single-flight FIFO ordering and monotonic seq across recreate cycles.
 */
export class ListenerRegistry {
    private readonly listeners = new Map<string, SessionListener>()

    bind(id: string, listener: AgentEventListener): () => void {
        if (this.listeners.has(id)) {
            return () => {}
        }

        let delivery: ReturnType<typeof createAgentEventSmoother> | undefined
        let previousEnd: Promise<void> = Promise.resolve()
        let seq = 0
        const nextSeq = () => ++seq

        const binding: SessionListener = {
            push: event => {
                delivery ??= createAgentEventSmoother(async nextEvent => {
                    if (this.listeners.get(id) !== binding) return
                    try {
                        await listener.onEvent(nextEvent)
                    } catch (error) {
                        console.error("事件发送失败", id, nextEvent.type, error)
                    }
                }, {after: previousEnd, nextSeq})
                delivery.push(event)
            },
            flush: () => {
                const pending = delivery
                delivery = undefined
                if (!pending) return undefined
                const ended = pending.end()
                previousEnd = ended.then(() => undefined, () => undefined)
                return ended
            },
        }

        this.listeners.set(id, binding)
        return () => {
            if (this.listeners.get(id) !== binding) return
            this.listeners.delete(id)
            const pending = delivery
            delivery = undefined
            if (pending) {
                const disposed = pending.dispose()
                previousEnd = disposed.then(() => undefined, () => undefined)
            }
        }
    }

    push(id: string, event: AgentEventDelivery): void {
        this.listeners.get(id)?.push(event)
    }

    flush(id: string): Promise<void> | undefined {
        return this.listeners.get(id)?.flush()
    }
}
