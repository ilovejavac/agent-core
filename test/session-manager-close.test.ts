import assert from "node:assert/strict"
import test from "node:test"
import {setTimeout as sleep} from "node:timers/promises"
import type {AgentEvent, UserOperation} from "../src/index.ts"
import {AbstractAgent} from "../src/agent/core.ts"
import {
    createAgentLifeFromPersistence,
    createMemoryPersistence,
    createMemorySessionLock,
    createPendingStoreFromPersistence,
    createSessionStoreFromPersistence,
    type HistoryStore,
    type PendingMessage,
} from "../src/agent/store/index.ts"
import {SessionManager} from "../src/session-manager.ts"
import {submission, userInput} from "./helpers/session-fixtures.ts"

test("another Pod can interrupt a running session during remote close and wait for history to flush", {timeout: 3_000}, async () => {
    let pending: PendingMessage[] = []
    let wakeConsumer: (() => void) | undefined
    let waitingReads = 0
    let immediateReads = 0
    const storedSubmissions: PendingMessage[] = []
    const consumerWaiting = Promise.withResolvers<void>()
    const history: string[] = []
    const replies = createPendingStoreFromPersistence(createMemoryPersistence())
    const takePending = () => {
        const batch = pending
        pending = []
        return batch
    }
    const store: HistoryStore = {
        async load_history_from_store() { return [] },
        async append_history_to_store(_id, event) {
            await sleep(25)
            if (event.type === "run.ended") history.push(event.payload.status)
        },
        async submit_pending_messages(message) {
            if ("kind" in message && message.kind === "session-close-result") {
                await replies.submit_pending_messages(message)
                return
            }
            storedSubmissions.push(structuredClone(message))
            pending.push(message)
            wakeConsumer?.()
        },
        async recall_pending_messages() {
            immediateReads++
            return takePending()
        },
        async wait_and_recall_pending_messages(id, signal) {
            if (id !== "test-session") return replies.wait_and_recall_pending_messages(id, signal)
            if (pending.length === 0 && !signal.aborted) {
                await new Promise<void>(resolve => {
                    const wake = () => {
                        signal.removeEventListener("abort", wake)
                        wakeConsumer = undefined
                        resolve()
                    }
                    wakeConsumer = wake
                    signal.addEventListener("abort", wake, {once: true})
                    waitingReads++
                    if (waitingReads === 1) consumerWaiting.resolve()
                })
            }
            return takePending()
        },
    }

    const inputStarted = Promise.withResolvers<void>()
    const interrupted = Promise.withResolvers<void>()
    let listener: ((event: AgentEvent) => void) | undefined
    let creations = 0
    let seq = 0

    class TestAgent extends AbstractAgent {
        constructor(id: string) { super(id) }

        protected override async sendUserInput() {}

        protected override async handleControlInput() {}

        private emitRunEnd(status: "succeeded" | "cancelled" | "unknown") {
            listener?.({
                type: "run.ended", id: String(++seq), sessionId: this.id,
                runId: "test-run", seq, timestamp: Date.now(), payload: {status},
            })
        }

        override async handleInput(operation: UserOperation): Promise<void> {
            if (operation.kind === "user-input") {
                inputStarted.resolve()
                await interrupted.promise
                this.emitRunEnd("succeeded")
            } else if (operation.kind === "user-interrupt") {
                this.emitRunEnd("cancelled")
                interrupted.resolve()
            }
        }

        override subscribe(onEvent: (event: AgentEvent) => void): () => void {
            listener = onEvent
            return () => { listener = undefined }
        }

        override async waitForEnd(): Promise<void> {}

        protected override async doDispose(): Promise<void> {
            this.emitRunEnd("unknown")
        }
    }

    const life = createAgentLifeFromPersistence(createMemoryPersistence())
    let receivedApiKey = ""
    const owner = new SessionManager(store, life, async (id, _options, _skills, credentials) => {
        creations++
        receivedApiKey = credentials.apiKey
        return new TestAgent(id)
    })
    const otherPod = new SessionManager(store, life, async () => {
        throw new Error("The session is already running on the owner Pod")
    })

    try {
        const input = submission({
            kind: "user-input", mode: "steer", prompt: "hello",
            attachments: [], mentions: [],
        })
        input.credentials.apiKey = "sk-runtime-only"
        await Promise.all([owner.submit(input), owner.submit(submission({kind: "user-resume"}))])
        await inputStarted.promise
        await consumerWaiting.promise
        await sleep(125)
        assert.equal(waitingReads, 1)
        assert.equal(immediateReads, 0)
        const ownerId = await life.alive(input.session)
        assert.equal(typeof ownerId, "string")
        assert.deepEqual(await otherPod.getActiveSessions(), [{sessionId: input.session, ownerId}])

        const closing = otherPod.close(input.session)
        await closing

        assert.equal(creations, 1)
        assert.equal(receivedApiKey, "sk-runtime-only")
        assert.doesNotMatch(JSON.stringify(storedSubmissions), /sk-runtime-only/)
        assert.equal(immediateReads, 1)
        assert.deepEqual(history, ["cancelled", "succeeded", "unknown"])
        assert.deepEqual(await otherPod.getActiveSessions(), [])
    } finally {
        interrupted.resolve()
        await owner.close("test-session")
    }
})

test("returns no active sessions when agent life cannot list them", async () => {
    const store = createSessionStoreFromPersistence(createMemoryPersistence())
    const manager = new SessionManager(store, {
        async alive() { return false },
        async report() {},
    }, async () => {
        throw new Error("Listing active sessions must not start a session")
    })

    assert.deepEqual(await manager.getActiveSessions(), [])
})

test("a close queued during disposal cannot close the replacement session", {timeout: 3_000}, async () => {
    const baseStore = createSessionStoreFromPersistence(createMemoryPersistence())
    const lateCloseQueued = Promise.withResolvers<void>()
    let closeRequests = 0
    const store = {
        ...baseStore,
        async enqueueControl(message: Parameters<typeof baseStore.enqueueControl>[0]) {
            await baseStore.enqueueControl(message)
            if (message.kind === "session-close" && ++closeRequests === 2) {
                lateCloseQueued.resolve()
            }
        },
    }
    const disposing = Promise.withResolvers<void>()
    const releaseDisposal = Promise.withResolvers<void>()
    let disposals = 0
    const handledInputs: string[] = []
    const liveSessions = new Map<string, string>()
    const life = {
        async alive(id: string) { return liveSessions.get(id) ?? false },
        async report(id: string, ownerId: string) { liveSessions.set(id, ownerId) },
        async release(id: string, ownerId: string) {
            if (liveSessions.get(id) === ownerId) liveSessions.delete(id)
        },
    }
    class TestAgent extends AbstractAgent {
        constructor(id: string) { super(id) }

        protected override async sendUserInput() {}

        protected override async handleControlInput() {}

        override async handleInput(input: UserOperation) { handledInputs.push(input.kind) }

        override subscribe() { return () => {} }

        override async waitForEnd() {}

        protected override async doDispose(): Promise<void> {
            disposals++
            disposing.resolve()
            await releaseDisposal.promise
        }
    }
    const owner = new SessionManager(store, life, async id => new TestAgent(id))
    const otherPod = new SessionManager(store, life, async () => {
        assert.fail("Close must not start a new agent")
    })
    await otherPod.close("unknown-session")
    assert.deepEqual(await store.recall_pending_messages("unknown-session"), [])

    const input = submission({kind: "user-resume"})
    await owner.submit(input)
    let completed = false
    const closing = otherPod.close(input.session).then(() => { completed = true })
    try {
        await disposing.promise
        assert.equal(completed, false)
        const closingAgain = otherPod.close(input.session)
        await lateCloseQueued.promise
        releaseDisposal.resolve()
        await closing
        await owner.submit(input)
        await closingAgain
        assert.deepEqual(handledInputs, ["user-resume", "user-interrupt", "user-resume"])
        assert.equal(disposals, 2)
    } finally {
        releaseDisposal.resolve()
        await owner.close(input.session)
    }
    await otherPod.close(input.session)
    assert.deepEqual(await store.recall_pending_messages(input.session), [])
})

test("session ID __proto__ registers active owner, appears in getActiveSessions, and runs cleanly", {timeout: 5_000}, async () => {
    const persistence = createMemoryPersistence()
    const life = createAgentLifeFromPersistence(persistence)
    const lock = createMemorySessionLock()

    const started = Promise.withResolvers<void>()
    const releaseAgent = Promise.withResolvers<void>()
    const handledPrompts: string[] = []

    class TestAgent extends AbstractAgent {
        constructor(id: string) { super(id) }
        protected override async sendUserInput() {}
        protected override async handleControlInput() {}
        override subscribe() { return () => {} }
        override async waitForEnd() {
            await releaseAgent.promise
        }
        protected override async doDispose() {}
        override async handleInput(input: UserOperation) {
            if (input.kind === "user-input") {
                handledPrompts.push(input.prompt)
                started.resolve()
            }
        }
    }

    const manager = new SessionManager(
        createSessionStoreFromPersistence(persistence),
        life,
        async id => new TestAgent(id),
        undefined,
        {lock},
    )

    try {
        await manager.submit(userInput("hello-proto", "__proto__"))
        await started.promise

        const ownerId = await life.alive("__proto__")
        assert.equal(typeof ownerId, "string")
        assert.deepEqual(await manager.getActiveSessions(), [{sessionId: "__proto__", ownerId: ownerId as string}])
        assert.deepEqual(handledPrompts, ["hello-proto"])
    } finally {
        releaseAgent.resolve()
        await manager.close("__proto__")
    }
    assert.equal(await life.alive("__proto__"), false)
    assert.deepEqual(await manager.getActiveSessions(), [])
})
