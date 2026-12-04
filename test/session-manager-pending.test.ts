import assert from "node:assert/strict"
import test from "node:test"
import {
    createManagerBuilder,
    type SessionManager as PublicSessionManager,
    type Submission,
    type UserOperation,
} from "../src/index.ts"
import {AbstractAgent} from "../src/agent/core.ts"
import {
    createAgentLifeFromPersistence,
    createMemoryPersistence,
    createMemorySessionLock,
    createSessionStoreFromPersistence,
    pendingStorageKey,
} from "../src/agent/store/index.ts"
import {SessionManager} from "../src/session-manager.ts"
import {userInput} from "./helpers/session-fixtures.ts"

test("loadPending inspects active queued submissions non-destructively across Pods and clears after consumption", {timeout: 5_000}, async () => {
    const persistence = createMemoryPersistence()
    const life = createAgentLifeFromPersistence(persistence)
    const lock = createMemorySessionLock()

    const agentStartupGate = Promise.withResolvers<void>()
    const handledPrompts: string[] = []
    const allHandled = Promise.withResolvers<void>()

    class TestAgent extends AbstractAgent {
        constructor(id: string) { super(id) }
        protected override async sendUserInput() {}
        protected override async handleControlInput() {}
        override subscribe() { return () => {} }
        override async waitForEnd() {}
        protected override async doDispose() {}
        override async handleInput(input: UserOperation) {
            if (input.kind === "user-input") {
                handledPrompts.push(input.prompt)
                if (handledPrompts.length === 2) allHandled.resolve()
            }
        }
    }

    const ownerPod: PublicSessionManager = new SessionManager(
        createSessionStoreFromPersistence(persistence),
        life,
        async id => {
            await agentStartupGate.promise
            return new TestAgent(id)
        },
        undefined,
        {lock},
    )
    const readerPod: PublicSessionManager = new SessionManager(
        createSessionStoreFromPersistence(persistence),
        life,
        async () => { throw new Error("reader pod should not create agent") },
        undefined,
        {lock},
    )

    assert.deepEqual(await ownerPod.loadPending("race-session"), [])

    await ownerPod.submit(userInput("first"))
    await ownerPod.submit(userInput("second"))

    // Both owner and remote Pod observe the exact queued submissions without consuming them.
    const fromOwner: Submission[] = await ownerPod.loadPending("race-session")
    const fromReader: Submission[] = await readerPod.loadPending("race-session")
    assert.deepEqual(
        fromOwner.map(item => item.operation.kind === "user-input" ? item.operation.prompt : item.operation.kind),
        ["first", "second"],
    )
    assert.deepEqual(fromReader, fromOwner)
    assert.equal("credentials" in (fromOwner[0] as Record<string, unknown>), false)

    // Repeated reads remain non-destructive; letting the agent start still processes both messages.
    agentStartupGate.resolve()
    await allHandled.promise
    await ownerPod.close("race-session")

    assert.deepEqual(handledPrompts, ["first", "second"])
    assert.deepEqual(await ownerPod.loadPending("race-session"), [])
    assert.deepEqual(await readerPod.loadPending("race-session"), [])
})

test("loadPending excludes control messages, stale generations, and truncated tails", async () => {
    const persistence = createMemoryPersistence()
    const life = createAgentLifeFromPersistence(persistence)
    const store = createSessionStoreFromPersistence(persistence)
    const manager = new SessionManager(
        store,
        life,
        async () => { throw new Error("unexpected agent creation") },
    )

    const sessionId = "diag-session"
    const {credentials: _c1, ...staleSubmission} = userInput("stale-gen", sessionId)
    const {credentials: _c2, ...activeSubmission} = userInput("active-gen", sessionId)
    const closeControl = {
        kind: "session-close" as const,
        session: sessionId,
        replyTo: "@agent-core/close/reply-1",
        expiresAt: Date.now() + 30_000,
        ownerId: "owner-2",
    }

    const raw = [
        JSON.stringify({kind: "session-owner", generation: "owner-2", fencingToken: 2}),
        JSON.stringify({generation: "owner-1", message: staleSubmission}),
        JSON.stringify({generation: "owner-2", message: activeSubmission}),
        JSON.stringify({generation: "owner-2", message: closeControl}),
        '{"generation":"owner-2","message":',
    ].join("\n")
    await persistence.write(pendingStorageKey(sessionId), raw)

    // When no owner is alive, generation-scoped records are stale and must not be returned.
    assert.deepEqual(await manager.loadPending(sessionId), [])

    // Once owner-2 is active, only owner-2's non-control Submission is returned.
    await life.report(sessionId, "owner-2", 2)
    const pending = await manager.loadPending(sessionId)
    assert.deepEqual(pending, [activeSubmission])

    // Once owner-2 is released, stale records are hidden again.
    await life.release?.(sessionId, "owner-2")
    assert.deepEqual(await manager.loadPending(sessionId), [])
})

test("loadPending works through createManagerBuilder and rejects reserved session IDs", async () => {
    const manager = createManagerBuilder().build()
    assert.deepEqual(await manager.loadPending("empty-session"), [])
    await assert.rejects(
        () => manager.loadPending("@agent-core/close/abc"),
        /Reserved session id/,
    )
})
