import type {AgentEventDelivery} from "./event.ts"
import {idWorker} from "./id-worker.ts"

const maxTimerMs = 2_147_483_647
const graphemeSegmenter = new Intl.Segmenter(undefined, {granularity: "grapheme"})
const asciiWordChar = /^[A-Za-z0-9_]$/
const maxWordLookahead = 6
const largeTextThreshold = 2048

type Delta = Extract<AgentEventDelivery, {type: "message.delta"}>
type ToolUpdate = Extract<AgentEventDelivery, {type: "tool.execution.updated"}>

type DeltaItem = {kind: "delta"; source: Delta; text: string; sealed: boolean}
type ToolUpdateItem = {kind: "tool_update"; toolCallId: string; event: ToolUpdate; dropped: boolean}
type EventItem = {kind: "event"; event: AgentEventDelivery}
type QueueItem = DeltaItem | ToolUpdateItem | EventItem

export type AgentEventSmootherOptions = {
    /** Minimum interval between paced delta / tool-update frames in ms (default: 20). */
    intervalMs?: number
    /** Target max lag budget for text deltas in ms; 0 disables splitting (default: 120). */
    targetLagMs?: number
    /** Target max lag budget for thinking_summary deltas in ms (default: min(60, targetLagMs)). */
    thinkingTargetLagMs?: number
    /** Minimum grapheme clusters emitted per paced delta frame (default: 2). */
    minCharsPerTick?: number
    /** Optional prerequisite promise to wait for before writing the first event. */
    after?: Promise<unknown>
    /** Optional external monotonic sequence generator shared across smoother instances. */
    nextSeq?: () => number
}

function isSamePart(first: Delta, next: Delta): boolean {
    return first.sessionId === next.sessionId && first.runId === next.runId && first.turnId === next.turnId &&
        first.payload.messageId === next.payload.messageId && first.payload.partIndex === next.payload.partIndex &&
        first.payload.kind === next.payload.kind
}

function isBypassEvent(event: AgentEventDelivery): boolean {
    return event.type === "tool.execution.started" ||
        event.type === "tool.execution.updated" ||
        event.type === "tool.execution.ended"
}

function isHighSurrogate(codeUnit: number): boolean {
    return codeUnit >= 0xD800 && codeUnit <= 0xDBFF
}

function findSafeUnsealedEnd(text: string): number {
    let end = text.length
    while (end > 0 && isHighSurrogate(text.charCodeAt(end - 1))) {
        end--
    }
    if (end > 0 && text.charCodeAt(end - 1) === 0x200D) {
        const tailStart = Math.max(0, end - 64)
        let lastSegmentStart = tailStart
        for (const {index} of graphemeSegmenter.segment(text.slice(tailStart, end))) {
            lastSegmentStart = tailStart + index
        }
        end = lastSegmentStart
    }
    return end
}

function sliceDelta(
    text: string,
    kind: Delta["payload"]["kind"],
    sealed: boolean,
    intervalMs: number,
    targetLagMs: number,
    thinkingTargetLagMs: number,
    minCharsPerTick: number,
): {chunk: string; rest: string} {
    if (!text) return {chunk: "", rest: ""}
    if (sealed) return {chunk: text, rest: ""}

    const safeEnd = findSafeUnsealedEnd(text)
    if (safeEnd === 0) return {chunk: "", rest: text}

    const lagBudgetMs = kind === "thinking_summary" ? thinkingTargetLagMs : targetLagMs
    const targetFrames = lagBudgetMs === 0 ? 1 : Math.max(1, Math.round(lagBudgetMs / intervalMs))
    if (targetFrames <= 1) {
        return {chunk: text.slice(0, safeEnd), rest: text.slice(safeEnd)}
    }

    if (safeEnd > largeTextThreshold) {
        const approxCut = Math.max(minCharsPerTick, Math.ceil(safeEnd / targetFrames))
        const windowEnd = Math.min(safeEnd, approxCut + 64)
        const segments = Array.from(graphemeSegmenter.segment(text.slice(0, windowEnd)))
        let targetIndex = segments.findIndex(segment => segment.index + segment.segment.length >= approxCut)
        if (targetIndex === -1) targetIndex = segments.length - 1
        let targetCount = Math.max(minCharsPerTick, targetIndex + 1)
        targetCount = snapAsciiWordBoundary(segments, Math.min(targetCount, segments.length))
        const cut = targetCount < segments.length ? segments[targetCount]!.index : windowEnd
        return {chunk: text.slice(0, cut), rest: text.slice(cut)}
    }

    const segments = Array.from(graphemeSegmenter.segment(text.slice(0, safeEnd)))
    const total = segments.length
    if (total === 0) return {chunk: "", rest: text}

    let targetCount = Math.min(total, Math.max(minCharsPerTick, Math.ceil(total / targetFrames)))
    targetCount = snapAsciiWordBoundary(segments, targetCount)
    const cut = targetCount < total ? segments[targetCount]!.index : safeEnd
    return {chunk: text.slice(0, cut), rest: text.slice(cut)}
}

function snapAsciiWordBoundary(segments: readonly Intl.SegmentData[], targetCount: number): number {
    const total = segments.length
    if (targetCount >= total || targetCount <= 0) return targetCount
    const before = segments[targetCount - 1]!.segment
    const after = segments[targetCount]!.segment
    if (!asciiWordChar.test(before) || !asciiWordChar.test(after)) return targetCount

    const limit = Math.min(total, targetCount + maxWordLookahead)
    for (let index = targetCount + 1; index < limit; index++) {
        if (!asciiWordChar.test(segments[index]!.segment)) return index
    }
    if (limit === total) return total
    return targetCount
}

function validateRange(name: string, value: number, min: number, max: number): void {
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new RangeError(`${name} is outside the supported range`)
    }
}

export function createAgentEventSmoother(
    write: (event: AgentEventDelivery) => void | Promise<void>,
    options: AgentEventSmootherOptions = {},
) {
    const intervalMs = options.intervalMs ?? 20
    const targetLagMs = options.targetLagMs ?? 120
    const thinkingTargetLagMs = options.thinkingTargetLagMs ?? Math.min(60, targetLagMs)
    const minCharsPerTick = options.minCharsPerTick ?? 2

    validateRange("intervalMs", intervalMs, 1, maxTimerMs)
    validateRange("targetLagMs", targetLagMs, 0, maxTimerMs)
    validateRange("thinkingTargetLagMs", thinkingTargetLagMs, 0, maxTimerMs)
    validateRange("minCharsPerTick", minCharsPerTick, 1, maxTimerMs)

    let localSeq = 0
    const allocateSeq = options.nextSeq ?? (() => ++localSeq)

    const queue: QueueItem[] = []
    const pendingToolUpdates = new Map<string, ToolUpdateItem>()
    let active: DeltaItem | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let microtaskScheduled = false
    let writing = false
    let waitingAfter = options.after !== undefined
    let ended = false
    let disposed = false
    let settled = false
    let writeError: unknown
    let hasWriteError = false
    let lastDeltaAt = Number.NEGATIVE_INFINITY
    const lastToolUpdateAt = new Map<string, number>()

    const done = Promise.withResolvers<void>()
    void done.promise.catch(() => undefined)

    function clearDelayTimer(): void {
        if (timer !== undefined) {
            clearTimeout(timer)
            timer = undefined
        }
    }

    function finishIfDone(): void {
        if (settled || writing || waitingAfter) return
        if (!ended && !disposed) return
        if (!disposed && !hasWriteError && queue.length > 0) return

        settled = true
        clearDelayTimer()
        if (hasWriteError) done.reject(writeError)
        else done.resolve()
    }

    function sealActive(): void {
        if (!active) return
        active.sealed = true
        active = undefined
    }

    function insertBypass(item: EventItem | ToolUpdateItem): void {
        if (active && queue.length > 0 && queue[queue.length - 1] === active) {
            queue.splice(queue.length - 1, 0, item)
        } else {
            queue.push(item)
        }
    }

    function schedulePump(immediate = false): void {
        if (settled || writing || waitingAfter || hasWriteError) return
        if (disposed) {
            finishIfDone()
            return
        }

        while (queue.length > 0) {
            const head = queue[0]!
            if (head.kind === "tool_update" && head.dropped) {
                queue.shift()
                continue
            }
            break
        }

        if (queue.length === 0) {
            finishIfDone()
            return
        }

        const head = queue[0]!
        const hasFollowing = queue.length > 1

        if (head.kind === "delta" && !head.sealed) {
            if (findSafeUnsealedEnd(head.text) === 0) {
                clearDelayTimer()
                return
            }
            if (!hasFollowing && !immediate) {
                const elapsed = performance.now() - lastDeltaAt
                const remaining = Math.ceil(intervalMs - elapsed - 0.5)
                if (remaining > 0) {
                    if (timer === undefined) {
                        timer = setTimeout(() => {
                            timer = undefined
                            void pump()
                        }, remaining)
                    }
                    return
                }
            }
        } else if (head.kind === "tool_update" && !hasFollowing && !immediate && !ended) {
            const lastAt = lastToolUpdateAt.get(head.toolCallId) ?? Number.NEGATIVE_INFINITY
            const elapsed = performance.now() - lastAt
            const remaining = Math.ceil(intervalMs - elapsed - 0.5)
            if (remaining > 0) {
                if (timer === undefined) {
                    timer = setTimeout(() => {
                        timer = undefined
                        void pump()
                    }, remaining)
                }
                return
            }
        }

        clearDelayTimer()
        if (microtaskScheduled) return
        microtaskScheduled = true
        queueMicrotask(() => {
            microtaskScheduled = false
            void pump()
        })
    }

    async function emitEvent(event: AgentEventDelivery): Promise<boolean> {
        writing = true
        try {
            await write({...event, seq: allocateSeq()})
            return true
        } catch (error) {
            hasWriteError = true
            writeError = error
            clearDelayTimer()
            queue.length = 0
            pendingToolUpdates.clear()
            active = undefined
            return false
        } finally {
            writing = false
        }
    }

    async function pump(): Promise<void> {
        if (settled || writing || waitingAfter || hasWriteError) return
        if (disposed) {
            finishIfDone()
            return
        }

        while (!disposed && !hasWriteError && queue.length > 0) {
            const head = queue[0]!

            if (head.kind === "tool_update") {
                if (head.dropped) {
                    queue.shift()
                    continue
                }
                const hasFollowing = queue.length > 1
                if (!hasFollowing && !ended) {
                    const lastAt = lastToolUpdateAt.get(head.toolCallId) ?? Number.NEGATIVE_INFINITY
                    const remaining = Math.ceil(intervalMs - (performance.now() - lastAt) - 0.5)
                    if (remaining > 0) {
                        schedulePump(false)
                        return
                    }
                }
                queue.shift()
                if (pendingToolUpdates.get(head.toolCallId) === head) {
                    pendingToolUpdates.delete(head.toolCallId)
                }
                const event = head.event
                lastToolUpdateAt.set(head.toolCallId, performance.now())
                if (!(await emitEvent(event))) break
                continue
            }

            if (head.kind === "event") {
                queue.shift()
                if (head.event.type === "tool.execution.ended") {
                    lastToolUpdateAt.delete(head.event.payload.toolCallId)
                }
                if (!(await emitEvent(head.event))) break
                continue
            }

            // head.kind === "delta"
            if (!head.sealed) {
                if (findSafeUnsealedEnd(head.text) === 0) {
                    return
                }
                const hasFollowing = queue.length > 1
                if (!hasFollowing) {
                    const remaining = Math.ceil(intervalMs - (performance.now() - lastDeltaAt) - 0.5)
                    if (remaining > 0) {
                        schedulePump(false)
                        return
                    }
                }
            }

            const {chunk, rest} = sliceDelta(
                head.text,
                head.source.payload.kind,
                head.sealed,
                intervalMs,
                targetLagMs,
                thinkingTargetLagMs,
                minCharsPerTick,
            )

            if (!chunk) {
                if (head.sealed) {
                    queue.shift()
                    continue
                }
                return
            }

            head.text = rest
            if (rest.length === 0) {
                queue.shift()
                if (active === head) active = undefined
            }

            const deltaEvent: Delta = {
                ...head.source,
                id: idWorker.newId(),
                payload: {...head.source.payload, delta: chunk},
            }
            lastDeltaAt = performance.now()
            if (!(await emitEvent(deltaEvent))) break
        }

        if (disposed || hasWriteError || (ended && queue.length === 0)) {
            finishIfDone()
            return
        }
        if (queue.length > 0) {
            schedulePump(false)
        }
    }

    if (options.after !== undefined) {
        void options.after.then(
            () => {
                waitingAfter = false
                schedulePump(false)
            },
            () => {
                waitingAfter = false
                schedulePump(false)
            },
        )
    }

    return {
        push(event: AgentEventDelivery): void {
            if (ended) throw new Error("The event input is closed")
            if (hasWriteError || disposed) return

            if (event.type === "message.delta") {
                if (!event.payload.delta) return
                if (active && !isSamePart(active.source, event)) {
                    sealActive()
                }
                if (active) {
                    active.text += event.payload.delta
                } else {
                    active = {kind: "delta", source: event, text: event.payload.delta, sealed: false}
                    queue.push(active)
                }
                schedulePump(false)
                return
            }

            if (isBypassEvent(event)) {
                if (event.type === "tool.execution.updated") {
                    const toolCallId = event.payload.toolCallId
                    const existing = pendingToolUpdates.get(toolCallId)
                    if (existing && !existing.dropped) {
                        existing.event = event
                    } else {
                        const item: ToolUpdateItem = {kind: "tool_update", toolCallId, event, dropped: false}
                        pendingToolUpdates.set(toolCallId, item)
                        insertBypass(item)
                    }
                    schedulePump(false)
                    return
                }

                if (event.type === "tool.execution.ended") {
                    const toolCallId = event.payload.toolCallId
                    const existing = pendingToolUpdates.get(toolCallId)
                    if (existing) {
                        existing.dropped = true
                        pendingToolUpdates.delete(toolCallId)
                    }
                }

                insertBypass({kind: "event", event})
                schedulePump(true)
                return
            }

            sealActive()
            queue.push({kind: "event", event})
            schedulePump(true)
        },

        end(): Promise<void> {
            ended = true
            sealActive()
            schedulePump(true)
            finishIfDone()
            return done.promise
        },

        dispose(): Promise<void> {
            ended = true
            disposed = true
            clearDelayTimer()
            queue.length = 0
            pendingToolUpdates.clear()
            active = undefined
            finishIfDone()
            return done.promise
        },
    }
}
