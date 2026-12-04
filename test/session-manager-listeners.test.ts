import assert from "node:assert/strict"
import test from "node:test"
import {setTimeout as sleep} from "node:timers/promises"
import {
    AgentSdk,
    type AgentEvent,
    type AgentEventDelivery,
    type UserOperation,
} from "../src/index.ts"
import {AbstractAgent} from "../src/agent/core.ts"
import {
    createAgentLifeFromPersistence,
    createMemoryPersistence,
    createMemorySessionLock,
    createSessionStoreFromPersistence,
} from "../src/agent/store/index.ts"
import {SessionManager} from "../src/session-manager.ts"
import {submission, userInput} from "./helpers/session-fixtures.ts"

test("stores complete messages and tool outcomes while streaming deltas and tool updates only to listeners", {timeout: 3_000}, async () => {
    const envelope = {sessionId: "test-session", runId: "run", timestamp: 0}
    const delta: AgentEvent = {
        type: "message.delta", ...envelope, seq: 2, id: "delta",
        payload: {messageId: "message", partIndex: 0, kind: "thinking_summary", delta: "你好🙂世界继续输出下一段"},
    }
    const turnStarted: AgentEvent = {type: "turn.started", ...envelope, seq: 1, id: "turn-start", payload: {turnId: "turn"}}
    const messageEnded: AgentEvent = {
        type: "message.ended", ...envelope, seq: 3, id: "message-end",
        payload: {messageId: "message", role: "assistant", content: [
            {partIndex: 0, kind: "thinking_summary", text: delta.payload.delta},
            {partIndex: 1, kind: "text", text: "Complete answer"},
        ]},
    }
    const toolStarted: AgentEvent = {
        type: "tool.execution.started", ...envelope, seq: 4, id: "tool-start", payload: {toolCallId: "call", toolName: "read"},
    }
    const toolUpdated: AgentEvent = {
        type: "tool.execution.updated", ...envelope, seq: 5, id: "tool-update", payload: {toolCallId: "call", snapshot: {progress: 50}},
    }
    const toolEnded: AgentEvent = {
        type: "tool.execution.ended", ...envelope, seq: 6, id: "tool-end", payload: {toolCallId: "call", status: "succeeded"},
    }
    const compactionEnded: AgentEvent = {
        type: "context.compaction.ended", ...envelope, seq: 7, id: "compaction-end", payload: {
            compactionId: "compaction", trigger: "automatic", status: "succeeded",
            usage: {
                input: 25, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 25, contextTokens: 25,
                cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
            },
        },
    }
    const compactionResult: AgentEvent = {
        type: "context.compaction.result", ...envelope, seq: 8, id: "compaction-result", payload: {
            compactionId: "compaction", trigger: "automatic", sdk: AgentSdk.OhMyPi, summary: "Compacted context", entries: [{
                type: "compaction", id: "pi-entry", parentId: null, timestamp: new Date(0).toISOString(),
                summary: "Compacted context", firstKeptEntryId: "", tokensBefore: 100,
            }],
        },
    }
    const ended: AgentEvent = {type: "turn.ended", ...envelope, seq: 9, id: "turn-end", payload: {turnId: "turn", status: "succeeded"}}
    const history: AgentEvent[] = []
    const written: AgentEventDelivery[] = []
    const stored = Promise.withResolvers<void>()
    const firstWrite = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const historyBlocked = Promise.withResolvers<void>()
    const releaseHistory = Promise.withResolvers<void>()
    const liveEnded = Promise.withResolvers<void>()
    let firstWriteReceived = false
    const baseStore = createSessionStoreFromPersistence(createMemoryPersistence())
    const store = {
        ...baseStore,
        async load_history_from_store() { return history },
        async appendHistoryFenced(_id: string, event: AgentEvent) {
            history.push(event)
            if (event.type === "tool.execution.started") {
                historyBlocked.resolve()
                await releaseHistory.promise
            }
            if (event.type === "turn.ended") stored.resolve()
        },
    }
    class TestAgent extends AbstractAgent {
        private listener?: (event: AgentEvent) => void

        constructor(id: string) { super(id) }

        protected override async sendUserInput() {}

        protected override async handleControlInput() {}

        override subscribe(listener: (event: AgentEvent) => void): () => void {
            this.listener = listener
            return () => { this.listener = undefined }
        }

        override async handleInput() {
            for (const event of [turnStarted, delta, messageEnded, toolStarted, toolUpdated, toolEnded, compactionEnded, compactionResult, ended]) {
                this.listener?.(event)
            }
        }

        override async waitForEnd() {}

        protected override async doDispose() {}
    }
    const manager = new SessionManager(store, {
        async alive() { return false },
        async report() {},
    }, async id => new TestAgent(id))
    const input = submission({kind: "user-resume"})
    const unbind = manager.bindListener(input.session, {
        async onEvent(event) {
            written.push(event)
            if (event.type === "turn.ended") liveEnded.resolve()
            if (event.type === "message.ended" && !firstWriteReceived) {
                firstWriteReceived = true
                firstWrite.resolve()
                await release.promise
            }
        },
    })
    try {
        await manager.submit(input)
        await Promise.all([historyBlocked.promise, firstWrite.promise])
        assert.deepEqual(history, [turnStarted, messageEnded, toolStarted])
        assert.deepEqual(written.map(event => event.type), [
            "turn.started", "message.delta", "message.ended",
        ])
        assert.deepEqual(written.at(-1), {...messageEnded, seq: 3})
        release.resolve()
        await liveEnded.promise
        assert.deepEqual(history, [turnStarted, messageEnded, toolStarted])
        releaseHistory.resolve()
        await stored.promise
        assert.deepEqual(history, [turnStarted, messageEnded, toolStarted, toolEnded, compactionEnded, compactionResult, ended])
    } finally {
        release.resolve()
        releaseHistory.resolve()
        try {
            await manager.close(input.session)
        } finally {
            unbind()
        }
    }
    assert.equal(history.some((event: AgentEvent) => event.type === "message.delta" || event.type === "tool.execution.updated"), false)
    assert.equal(written.some((event: AgentEvent) => event.type === "context.compaction.result"), false)
    assert.equal(
        written.filter(event => event.type === "message.delta").map(event => event.payload.delta).join(""),
        delta.payload.delta,
    )
    assert.deepEqual(
        written.filter(event => event.type !== "message.delta" && event.type !== "tool.execution.updated")
            .map(event => [event.type, event.payload]),
        [
            ["turn.started", turnStarted.payload],
            ["message.ended", messageEnded.payload],
            ["tool.execution.started", toolStarted.payload],
            ["tool.execution.ended", toolEnded.payload],
            ["context.compaction.ended", compactionEnded.payload],
            ["turn.ended", ended.payload],
        ],
    )
})

test("keeps one listener per session across submissions and allows explicit rebinding", {timeout: 3_000}, async t => {
    const store = createSessionStoreFromPersistence(createMemoryPersistence())
    class TestAgent extends AbstractAgent {
        private listener?: (event: AgentEvent) => void
        private seq = 0

        constructor(id: string) { super(id) }

        protected override async sendUserInput() {}

        protected override async handleControlInput() {}

        override subscribe(listener: (event: AgentEvent) => void): () => void {
            this.listener = listener
            return () => { this.listener = undefined }
        }

        override async handleInput(input: UserOperation) {
            if (input.kind === "user-interrupt") return
            const runId = String(++this.seq)
            this.listener?.({
                type: "run.started", id: `${this.id}-${runId}`, sessionId: this.id,
                runId, seq: this.seq, timestamp: 0, payload: null,
            })
        }

        override async waitForEnd() {}

        protected override async doDispose() {}
    }
    const manager = new SessionManager(store, {
        async alive() { return false },
        async report() {},
    }, async id => new TestAgent(id))
    const first = submission({kind: "user-resume"})
    const second = {...first, session: "other-session"}
    t.after(async () => { await Promise.all([manager.close(first.session), manager.close(second.session)]) })

    const originalEvents: string[] = []
    const secondEvents: string[] = []
    const replacementEvents: string[] = []
    const originalReceived = Promise.withResolvers<void>()
    const unbindOriginal = manager.bindListener(first.session, {
        async onEvent(event) {
            originalEvents.push(event.id)
            if (originalEvents.length === 2) originalReceived.resolve()
        },
    })
    const unbindSecond = manager.bindListener(second.session, {
        async onEvent(event) { secondEvents.push(event.id) },
    })
    const replacementFirst = Promise.withResolvers<void>()
    const replacementSecond = Promise.withResolvers<void>()
    const replacement = {
        async onEvent(event: AgentEventDelivery) {
            replacementEvents.push(event.id)
            if (replacementEvents.length === 1) replacementFirst.resolve()
            if (replacementEvents.length === 2) replacementSecond.resolve()
        },
    }
    const unbindDuplicate = manager.bindListener(first.session, replacement)
    unbindDuplicate()
    await Promise.all([manager.submit(first), manager.submit(second), manager.submit(first)])
    await originalReceived.promise

    unbindOriginal()
    const unbindReplacement = manager.bindListener(first.session, replacement)
    unbindOriginal()
    unbindDuplicate()
    await manager.submit(first)
    await replacementFirst.promise
    await Promise.all([manager.close(first.session), manager.close(second.session)])
    await manager.submit(first)
    await replacementSecond.promise
    await manager.close(first.session)

    assert.deepEqual(originalEvents, [`${first.session}-1`, `${first.session}-2`])
    assert.deepEqual(secondEvents, [`${second.session}-1`])
    assert.deepEqual(replacementEvents, [`${first.session}-1`, `${first.session}-1`])
    unbindReplacement()
    unbindSecond()
})

test("a hung listener callback does not block subsequent submit() after agent dispose and history flush", {timeout: 5_000}, async () => {
    const persistence = createMemoryPersistence()
    const life = createAgentLifeFromPersistence(persistence)
    const lock = createMemorySessionLock()

    const listenerHung = Promise.withResolvers<void>()
    const releaseListener = Promise.withResolvers<void>()
    const firstDisposed = Promise.withResolvers<void>()
    const secondHandled = Promise.withResolvers<void>()
    const handledPrompts: string[] = []
    let agentNum = 0

    class TestAgent extends AbstractAgent {
        private listener?: (event: AgentEvent) => void
        private readonly num: number
        constructor(id: string, num: number) {
            super(id)
            this.num = num
        }
        protected override async sendUserInput() {}
        protected override async handleControlInput() {}
        override subscribe(listener: (event: AgentEvent) => void) {
            this.listener = listener
            return () => { this.listener = undefined }
        }
        override async waitForEnd() {}
        protected override async doDispose() {
            if (this.num === 1) firstDisposed.resolve()
        }
        override async handleInput(input: UserOperation) {
            if (input.kind === "user-input") {
                handledPrompts.push(input.prompt)
                this.listener?.({
                    type: "run.started",
                    id: `evt-${this.num}`,
                    sessionId: this.id,
                    runId: `r-${this.num}`,
                    seq: 1,
                    timestamp: 0,
                    payload: null,
                })
                if (input.prompt === "second-while-listener-hung") {
                    secondHandled.resolve()
                }
            }
        }
    }

    const manager = new SessionManager(
        createSessionStoreFromPersistence(persistence),
        life,
        async id => new TestAgent(id, ++agentNum),
        undefined,
        {lock, lockTimeoutMs: 100},
    )

    const unbind = manager.bindListener("race-session", {
        async onEvent(event) {
            if (event.id === "evt-1") {
                listenerHung.resolve()
                await releaseListener.promise
            }
        },
    })

    try {
        await manager.submit(userInput("first-triggers-hung-listener"))
        await Promise.all([listenerHung.promise, firstDisposed.promise])

        // Listener callback is STILL hanging indefinitely; new submit() MUST succeed
        // without hitting the 100ms lock timeout!
        const t0 = performance.now()
        await manager.submit(userInput("second-while-listener-hung"))
        const submitMs = performance.now() - t0
        assert.ok(submitMs < 100, `Expected submit() not to block on hung listener, took ${submitMs}ms`)

        await secondHandled.promise
        assert.deepEqual(handledPrompts, ["first-triggers-hung-listener", "second-while-listener-hung"])

        // Even while listener is STILL hung, local manager.close() must NOT hang!
        const closeStart = performance.now()
        await manager.close("race-session")
        assert.ok(performance.now() - closeStart < 200, "Expected close() not to hang on hung listener")
    } finally {
        releaseListener.resolve()
        await manager.close("race-session")
        unbind()
    }
})

test("async listener preserves single-flight FIFO event order across recreate cycles and consecutive submissions", {timeout: 5_000}, async () => {
    const persistence = createMemoryPersistence()
    const life = createAgentLifeFromPersistence(persistence)
    const lock = createMemorySessionLock()

    let runNum = 0
    const firstTurnEnding = Promise.withResolvers<void>()
    const allowFirstFinalRecall = Promise.withResolvers<void>()
    const secondDisposed = Promise.withResolvers<void>()
    const allDelivered = Promise.withResolvers<void>()

    class TestAgent extends AbstractAgent {
        private listener?: (event: AgentEvent) => void
        private readonly num: number
        private waitCalls = 0
        constructor(id: string, num: number) {
            super(id)
            this.num = num
        }
        protected override async sendUserInput() {}
        protected override async handleControlInput() {}
        override subscribe(listener: (event: AgentEvent) => void) {
            this.listener = listener
            return () => { this.listener = undefined }
        }
        override async waitForEnd() {
            this.waitCalls++
            if (this.num === 1 && this.waitCalls === 2) {
                firstTurnEnding.resolve()
                await allowFirstFinalRecall.promise
            }
        }
        protected override async doDispose() {
            if (this.num === 2) secondDisposed.resolve()
        }
        override async handleInput(input: UserOperation) {
            if (input.kind !== "user-input") return
            for (const step of ["started", "message", "ended"]) {
                this.listener?.({
                    type: "run.started",
                    id: `run${this.num}-${step}`,
                    sessionId: this.id,
                    runId: `r${this.num}`,
                    seq: 1,
                    timestamp: 0,
                    payload: null,
                })
            }
        }
    }

    const manager = new SessionManager(
        createSessionStoreFromPersistence(persistence),
        life,
        async id => new TestAgent(id, ++runNum),
        undefined,
        {lock},
    )

    let inFlight = 0
    let maxInFlight = 0
    const delivered: Array<{id: string; seq: number}> = []

    const unbind = manager.bindListener("race-session", {
        async onEvent(event) {
            inFlight++
            maxInFlight = Math.max(maxInFlight, inFlight)
            await sleep(15)
            delivered.push({id: event.id, seq: event.seq})
            inFlight--
            if (delivered.length === 9) allDelivered.resolve()
        },
    })

    try {
        // Run 1 starts; before its final recall, submit Run 2 (same-owner recreate while listener is mid-flight).
        await manager.submit(userInput("turn-1"))
        await firstTurnEnding.promise
        await manager.submit(userInput("turn-2"))
        allowFirstFinalRecall.resolve()

        // Wait for Run 2 to dispose (while listener is still draining Run 1 / Run 2 events), then submit Run 3.
        await secondDisposed.promise
        await manager.submit(userInput("turn-3"))

        await allDelivered.promise
        assert.equal(maxInFlight, 1, "listener.onEvent must never be invoked concurrently")
        assert.deepEqual(delivered, [
            {id: "run1-started", seq: 1},
            {id: "run1-message", seq: 2},
            {id: "run1-ended", seq: 3},
            {id: "run2-started", seq: 4},
            {id: "run2-message", seq: 5},
            {id: "run2-ended", seq: 6},
            {id: "run3-started", seq: 7},
            {id: "run3-message", seq: 8},
            {id: "run3-ended", seq: 9},
        ])
    } finally {
        allowFirstFinalRecall.resolve()
        await manager.close("race-session")
        unbind()
    }
})
