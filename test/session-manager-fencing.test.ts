import assert from "node:assert/strict"
import test from "node:test"
import {setTimeout as sleep} from "node:timers/promises"
import {
    StaleFencingTokenError,
    type AgentEvent,
    type UserOperation,
} from "../src/index.ts"
import {AbstractAgent} from "../src/agent/core.ts"
import {
    createAgentLifeFromPersistence,
    createMemoryPersistence,
    createMemorySessionLock,
    createSessionStoreFromPersistence,
    historyStorageKey,
} from "../src/agent/store/index.ts"
import {SessionManager} from "../src/session-manager.ts"
import {userInput} from "./helpers/session-fixtures.ts"

test("stale fencing token from a prior owner cannot modify shared queue or history after newer owner takes over", {timeout: 5_000}, async () => {
    const historyPersistence = createMemoryPersistence()
    const pendingPersistence = createMemoryPersistence()
    const lock = createMemorySessionLock()
    const life = createAgentLifeFromPersistence(createMemoryPersistence())

    const owner1Started = Promise.withResolvers<void>()
    const releaseOwner1 = Promise.withResolvers<void>()
    const allowOwner2Start = Promise.withResolvers<void>()
    const owner2Handled = Promise.withResolvers<void>()
    const owner2Done = Promise.withResolvers<void>()

    let owner1Emit: ((event: AgentEvent) => void) | undefined
    const owner2Prompts: string[] = []

    const originalConsoleError = console.error
    console.error = () => {}

    try {
        class StaleAgent extends AbstractAgent {
            constructor(id: string) { super(id) }
            protected override async sendUserInput() {}
            protected override async handleControlInput() {}
            override subscribe(listener: (event: AgentEvent) => void) {
                owner1Emit = listener
                return () => { owner1Emit = undefined }
            }
            override async waitForEnd() {}
            protected override async doDispose() {}
            override async handleInput(input: UserOperation) {
                if (input.kind === "user-input") {
                    owner1Emit?.({
                        type: "run.started",
                        id: "owner1-valid-event",
                        sessionId: this.id,
                        runId: "r1",
                        seq: 1,
                        timestamp: 0,
                        payload: null,
                    })
                    owner1Started.resolve()
                    await releaseOwner1.promise
                    // After takeover, stale owner 1 tries to emit another history event!
                    owner1Emit?.({
                        type: "run.ended",
                        id: "owner1-stale-event",
                        sessionId: this.id,
                        runId: "r1",
                        seq: 2,
                        timestamp: 0,
                        payload: {status: "succeeded"},
                    })
                }
            }
        }

        class NewOwnerAgent extends AbstractAgent {
            private listener?: (event: AgentEvent) => void
            constructor(id: string) { super(id) }
            protected override async sendUserInput() {}
            protected override async handleControlInput() {}
            override subscribe(listener: (event: AgentEvent) => void) {
                this.listener = listener
                return () => { this.listener = undefined }
            }
            override async waitForEnd() {}
            protected override async doDispose() {
                owner2Done.resolve()
            }
            override async handleInput(input: UserOperation) {
                if (input.kind === "user-input") {
                    owner2Prompts.push(input.prompt)
                    this.listener?.({
                        type: "run.started",
                        id: "owner2-event",
                        sessionId: this.id,
                        runId: "r2",
                        seq: 1,
                        timestamp: 0,
                        payload: null,
                    })
                    owner2Handled.resolve()
                }
            }
        }

        const pod1Store = createSessionStoreFromPersistence({history: historyPersistence, pending: pendingPersistence})
        const pod2Store = createSessionStoreFromPersistence({history: historyPersistence, pending: pendingPersistence})

        const pod1 = new SessionManager(pod1Store, life, async id => new StaleAgent(id), undefined, {lock})
        const pod2 = new SessionManager(pod2Store, life, async id => {
            await allowOwner2Start.promise
            return new NewOwnerAgent(id)
        }, undefined, {lock})

        await pod1.submit(userInput("owner1-msg"))
        await owner1Started.promise
        // Let owner 1's valid history write complete before takeover.
        await sleep(20)
        const owner1Id = await life.alive("race-session")
        assert.equal(typeof owner1Id, "string")

        // Simulate owner 1 lease expiry in AgentLife while owner 1 is still stalled in memory.
        await life.release?.("race-session", owner1Id as string)

        // Pod 2 takes over with a higher fencing token BEFORE owner 1 resumes!
        await pod2.submit(userInput("owner2-msg"))

        // While owner 2's message is queued (before owner 2 even starts), stale token 1
        // CANNOT drain/modify the shared pending queue or append to history!
        await assert.rejects(
            () => pod1Store.recallForOwner("race-session", {generation: owner1Id as string, fencingToken: 1}),
            StaleFencingTokenError,
        )
        await assert.rejects(
            () => pod1Store.appendHistoryFenced("race-session", {
                type: "run.ended",
                id: "direct-stale-history",
                sessionId: "race-session",
                runId: "r1",
                seq: 3,
                timestamp: 0,
                payload: {status: "succeeded"},
            }, 1),
            StaleFencingTokenError,
        )

        // Wake up stalled owner 1 while owner 2 is taking over: stale owner 1's late event
        // and cleanup must NOT corrupt owner 2's pending message or history.
        releaseOwner1.resolve()
        await sleep(30)

        // Now let owner 2 start and consume its untouched pending message!
        allowOwner2Start.resolve()
        await owner2Handled.promise
        await owner2Done.promise

        // Even after owner 2 finishes and empties the queue, stale token 1 is still rejected.
        await assert.rejects(
            () => pod1Store.recallForOwner("race-session", {generation: owner1Id as string, fencingToken: 1}),
            StaleFencingTokenError,
        )

        assert.deepEqual(owner2Prompts, ["owner2-msg"])
        const historyEvents = await pod2Store.load_history_from_store("race-session")
        assert.deepEqual(
            historyEvents.map(event => event.id),
            ["owner1-valid-event", "owner2-event"],
        )
        const historyRaw = await historyPersistence.read(historyStorageKey("race-session"))
        assert.doesNotMatch(historyRaw?.value ?? "", /owner1-stale-event|direct-stale-history/)
    } finally {
        allowOwner2Start.resolve()
        releaseOwner1.resolve()
        console.error = originalConsoleError
    }
})

test("late heartbeat from an old owner cannot overwrite the new owner after takeover", {timeout: 5_000}, async () => {
    const persistence = createMemoryPersistence()
    const life = createAgentLifeFromPersistence(persistence)
    const lock = createMemorySessionLock()

    let capturedOldHeartbeat: (() => Promise<void>) | undefined
    const owner1Started = Promise.withResolvers<void>()
    const releaseOwner1 = Promise.withResolvers<void>()
    const owner2Started = Promise.withResolvers<void>()
    const releaseOwner2 = Promise.withResolvers<void>()

    const originalConsoleError = console.error
    console.error = () => {}

    try {
        class OldAgent extends AbstractAgent {
            constructor(id: string) { super(id) }
            protected override async sendUserInput() {}
            protected override async handleControlInput() {}
            override subscribe() { return () => {} }
            override async waitForEnd() {}
            protected override async doDispose() {}
            override startHeartbeat(report: () => Promise<void>) {
                capturedOldHeartbeat = report
            }
            override async handleInput() {
                owner1Started.resolve()
                await releaseOwner1.promise
            }
        }

        class NewAgent extends AbstractAgent {
            constructor(id: string) { super(id) }
            protected override async sendUserInput() {}
            protected override async handleControlInput() {}
            override subscribe() { return () => {} }
            override async waitForEnd() {}
            protected override async doDispose() {}
            override async handleInput() {
                owner2Started.resolve()
                await releaseOwner2.promise
            }
        }

        const pod1 = new SessionManager(
            createSessionStoreFromPersistence(persistence),
            life,
            async id => new OldAgent(id),
            undefined,
            {lock},
        )
        const pod2 = new SessionManager(
            createSessionStoreFromPersistence(persistence),
            life,
            async id => new NewAgent(id),
            undefined,
            {lock},
        )

        await pod1.submit(userInput("from-owner-1"))
        await owner1Started.promise
        const owner1Id = await life.alive("race-session")
        assert.equal(typeof owner1Id, "string")

        // Simulate owner 1 lease loss and takeover by pod 2.
        await life.release?.("race-session", owner1Id as string)
        await pod2.submit(userInput("from-owner-2"))
        await owner2Started.promise
        const owner2Id = await life.alive("race-session")
        assert.equal(typeof owner2Id, "string")
        assert.notEqual(owner2Id, owner1Id)

        // Fire old owner's late heartbeat callback directly.
        assert.ok(capturedOldHeartbeat)
        await capturedOldHeartbeat()

        // Active owner MUST still be owner 2, never overwritten back to owner 1!
        assert.equal(await life.alive("race-session"), owner2Id)
        assert.deepEqual(await pod2.getActiveSessions(), [{sessionId: "race-session", ownerId: owner2Id as string}])
    } finally {
        releaseOwner1.resolve()
        releaseOwner2.resolve()
        console.error = originalConsoleError
    }
})

test("old owner failing startup after takeover does not advance fencing token or break later submit()", {timeout: 5_000}, async () => {
    const persistence = createMemoryPersistence()
    const life = createAgentLifeFromPersistence(persistence)
    const lock = createMemorySessionLock()

    const owner1StartupEntered = Promise.withResolvers<void>()
    const failOwner1Startup = Promise.withResolvers<void>()
    const owner2Prompts: string[] = []
    const owner2FirstHandled = Promise.withResolvers<void>()
    const owner2SecondHandled = Promise.withResolvers<void>()
    const releaseOwner2 = Promise.withResolvers<void>()

    const originalConsoleError = console.error
    console.error = () => {}

    try {
        class NewOwnerAgent extends AbstractAgent {
            constructor(id: string) { super(id) }
            protected override async sendUserInput() {}
            protected override async handleControlInput() {}
            override subscribe() { return () => {} }
            override async waitForEnd() {
                await releaseOwner2.promise
            }
            protected override async doDispose() {}
            override async handleInput(input: UserOperation) {
                if (input.kind === "user-input") {
                    owner2Prompts.push(input.prompt)
                    if (input.prompt === "owner2-first") owner2FirstHandled.resolve()
                    if (input.prompt === "owner2-followup") owner2SecondHandled.resolve()
                }
            }
        }

        const pod1 = new SessionManager(
            createSessionStoreFromPersistence(persistence),
            life,
            async () => {
                owner1StartupEntered.resolve()
                await failOwner1Startup.promise
                throw new Error("old owner delayed startup failure")
            },
            undefined,
            {lock},
        )
        const pod2 = new SessionManager(
            createSessionStoreFromPersistence(persistence),
            life,
            async id => new NewOwnerAgent(id),
            undefined,
            {lock},
        )

        // Start owner 1 whose getCoreAgent hangs before failing.
        await pod1.submit(userInput("owner1-msg"))
        await owner1StartupEntered.promise
        const owner1Id = await life.alive("race-session")
        assert.equal(typeof owner1Id, "string")

        // Owner 1 loses liveness and pod 2 takes over as owner 2!
        await life.release?.("race-session", owner1Id as string)
        await pod2.submit(userInput("owner2-first"))
        await owner2FirstHandled.promise
        const owner2Id = await life.alive("race-session")
        assert.equal(typeof owner2Id, "string")
        assert.notEqual(owner2Id, owner1Id)

        // Now old owner 1 fails startup and runs finalizeOwnership cleanup!
        failOwner1Startup.resolve()
        await sleep(30)

        // Owner 2 must STILL be alive AND subsequent submit() must succeed and be consumed!
        assert.equal(await life.alive("race-session"), owner2Id)
        await pod1.submit(userInput("owner2-followup"))
        await owner2SecondHandled.promise

        releaseOwner2.resolve()
        await pod2.close("race-session")
        assert.deepEqual(owner2Prompts, ["owner2-first", "owner2-followup"])
    } finally {
        failOwner1Startup.resolve()
        releaseOwner2.resolve()
        console.error = originalConsoleError
    }
})

test("stale local session after multi-Pod takeover or TTL expiry does not break submit() or close() on the old Pod", {timeout: 5_000}, async () => {
    const persistence = createMemoryPersistence()
    const life = createAgentLifeFromPersistence(persistence, {ttlMs: 45})
    const lock = createMemorySessionLock()
    const originalConsoleError = console.error
    console.error = () => {}

    const pod1Started = Promise.withResolvers<void>()
    const releasePod1 = Promise.withResolvers<void>()
    const pod2FollowupHandled = Promise.withResolvers<void>()
    const releasePod2 = Promise.withResolvers<void>()
    const pod2Prompts: string[] = []

    class StalledPod1Agent extends AbstractAgent {
        constructor(id: string) { super(id) }
        protected override async sendUserInput() {}
        protected override async handleControlInput() {}
        override subscribe() { return () => {} }
        override async waitForEnd() {}
        protected override async doDispose() {}
        override startHeartbeat() {
            // Simulate stalled heartbeat so Owner 1's lease expires while still in pod1.sessions.
        }
        override async handleInput() {
            pod1Started.resolve()
            await releasePod1.promise
        }
    }

    class HealthyPod2Agent extends AbstractAgent {
        constructor(id: string) { super(id) }
        protected override async sendUserInput() {}
        protected override async handleControlInput() {}
        override subscribe() { return () => {} }
        override async waitForEnd() {
            await releasePod2.promise
        }
        protected override async doDispose() {}
        override async handleInput(input: UserOperation) {
            if (input.kind === "user-input") {
                pod2Prompts.push(input.prompt)
                if (input.prompt === "m3-via-pod1") pod2FollowupHandled.resolve()
            }
            if (input.kind === "user-interrupt") {
                releasePod2.resolve()
            }
        }
    }

    try {
        const pod1 = new SessionManager(
            createSessionStoreFromPersistence(persistence),
            life,
            async id => new StalledPod1Agent(id),
            undefined,
            {lock},
        )
        const pod2 = new SessionManager(
            createSessionStoreFromPersistence(persistence),
            life,
            async id => new HealthyPod2Agent(id),
            undefined,
            {lock},
        )

        await pod1.submit(userInput("m1"))
        await pod1Started.promise
        await sleep(60) // Owner 1's TTL expires while Owner 1 is STILL stuck in pod1.sessions!

        // Pod 2 takes over cleanly as Owner 2 (fencingToken = 2).
        await pod2.submit(userInput("m2"))

        // While Owner 1 is STILL stuck in pod1.sessions, submitting via Pod 1 MUST NOT throw
        // stale-fencing-token; it must evict the stale local entry and route to Pod 2's Owner 2!
        await pod1.submit(userInput("m3-via-pod1"))
        await pod2FollowupHandled.promise
        assert.deepEqual(pod2Prompts, ["m2", "m3-via-pod1"])

        // Calling pod1.close() while Owner 1 is still stuck must also close active Owner 2 on Pod 2!
        await pod1.close("race-session")
        assert.equal(await life.alive("race-session"), false)

        // Single-process recovery: if getCoreAgent hangs past TTL, a new submit() on the same
        // manager takes over with a fresh generation without replaying the hung message.
        const singlePersistence = createMemoryPersistence()
        const singleLife = createAgentLifeFromPersistence(singlePersistence, {ttlMs: 45})
        const singleLock = createMemorySessionLock()
        const singleRecovered = Promise.withResolvers<void>()
        const singlePrompts: string[] = []
        let singleAttempts = 0

        class SingleAgent extends AbstractAgent {
            constructor(id: string) { super(id) }
            protected override async sendUserInput() {}
            protected override async handleControlInput() {}
            override subscribe() { return () => {} }
            override async waitForEnd() {}
            protected override async doDispose() {}
            override async handleInput(input: UserOperation) {
                if (input.kind === "user-input") {
                    singlePrompts.push(input.prompt)
                    singleRecovered.resolve()
                }
            }
        }

        const singleManager = new SessionManager(
            createSessionStoreFromPersistence(singlePersistence),
            singleLife,
            async id => {
                singleAttempts++
                if (singleAttempts === 1) {
                    return await new Promise<never>(() => {})
                }
                return new SingleAgent(id)
            },
            undefined,
            {lock: singleLock},
        )

        await singleManager.submit(userInput("stuck-startup", "single-ttl-session"))
        await sleep(60) // Startup hung past TTL.
        await singleManager.submit(userInput("recovered-after-ttl", "single-ttl-session"))
        await singleRecovered.promise
        await singleManager.close("single-ttl-session")
        assert.deepEqual(singlePrompts, ["recovered-after-ttl"])
    } finally {
        releasePod1.resolve()
        releasePod2.resolve()
        console.error = originalConsoleError
    }
})
