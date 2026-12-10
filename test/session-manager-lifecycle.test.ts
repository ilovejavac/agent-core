import assert from "node:assert/strict"
import test from "node:test"
import {setTimeout as sleep} from "node:timers/promises"
import {
    SubmissionError,
    type AgentEvent,
    type Persistence,
    type SessionLock,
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
import {userInput} from "./helpers/session-fixtures.ts"

test("submit arriving before final recall is observed by the existing owner without releasing ownership", {timeout: 5_000}, async () => {
    const persistence = createMemoryPersistence()
    const store = createSessionStoreFromPersistence(persistence)
    const lock = createMemorySessionLock()
    const baseLife = createAgentLifeFromPersistence(createMemoryPersistence())

    const firstTurnEnding = Promise.withResolvers<void>()
    const allowFinalRecall = Promise.withResolvers<void>()
    const secondPromptHandled = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()

    const prompts: string[] = []
    const ownersReported: string[] = []
    const ownersReleased: string[] = []
    let agentCreations = 0
    let waitForEndCalls = 0

    const life = {
        ...baseLife,
        async report(id: string, ownerId: string) {
            if (!ownersReported.includes(ownerId)) ownersReported.push(ownerId)
            await baseLife.report(id, ownerId)
        },
        async release(id: string, ownerId: string) {
            ownersReleased.push(ownerId)
            await baseLife.release?.(id, ownerId)
            released.resolve()
        },
    }

    class TestAgent extends AbstractAgent {
        constructor(id: string) { super(id) }
        protected override async sendUserInput() {}
        protected override async handleControlInput() {}
        override subscribe() { return () => {} }
        protected override async doDispose() {}

        override async handleInput(input: UserOperation) {
            if (input.kind === "user-input") {
                prompts.push(input.prompt)
                if (input.prompt === "second-before-final-recall") {
                    secondPromptHandled.resolve()
                }
            }
        }

        override async waitForEnd() {
            waitForEndCalls++
            // Second waitForEnd call happens right after idleDone and right before acquiring shutdownLock!
            if (waitForEndCalls === 2) {
                firstTurnEnding.resolve()
                await allowFinalRecall.promise
            }
        }
    }

    const ownerPod = new SessionManager(store, life, async id => {
        agentCreations++
        return new TestAgent(id)
    }, undefined, {lock})

    const otherPod = new SessionManager(
        createSessionStoreFromPersistence(persistence),
        life,
        async () => {
            assert.fail("Existing owner should observe message before final recall; otherPod must not start a new owner")
        },
        undefined,
        {lock},
    )

    await ownerPod.submit(userInput("first"))
    await firstTurnEnding.promise

    // Owner is past idle and about to acquire shutdown lock for final recall.
    // Another Pod submits BEFORE final recall acquires the lock.
    await otherPod.submit(userInput("second-before-final-recall"))
    assert.deepEqual(ownersReleased, [])

    allowFinalRecall.resolve()
    await secondPromptHandled.promise
    await released.promise

    // Existing owner kept ownership across the recreate cycle and processed both prompts.
    assert.equal(ownersReported.length, 1)
    assert.equal(ownersReleased.length, 1)
    assert.equal(ownersReported[0], ownersReleased[0])
    assert.equal(agentCreations, 2)
    assert.deepEqual(prompts, ["first", "second-before-final-recall"])
})

test("submit arriving after empty final recall blocks until disposal, history flush, and owner release complete", {timeout: 5_000}, async () => {
    const timeline: string[] = []
    const basePersistence = createMemoryPersistence()
    const historyFlushStarted = Promise.withResolvers<void>()
    const releaseHistoryFlush = Promise.withResolvers<void>()
    const disposalStarted = Promise.withResolvers<void>()
    const releaseDisposal = Promise.withResolvers<void>()
    const secondPromptHandled = Promise.withResolvers<void>()
    const secondOwnerReleased = Promise.withResolvers<void>()

    const persistence: Persistence = {
        read: key => basePersistence.read(key),
        waitAndRead: (key, afterVersion, signal) => basePersistence.waitAndRead(key, afterVersion, signal),
        fence: basePersistence.fence ? (key, token, opts) => basePersistence.fence!(key, token, opts) : undefined,
        async write(key, value, options) {
            if (key.startsWith("pending/") && value.includes("after-shutdown")) {
                timeline.push("submit-2-write")
            }
            return basePersistence.write(key, value, options)
        },
        async append(key, chunk, options) {
            if (key.startsWith("pending/") && chunk.includes("after-shutdown")) {
                timeline.push("submit-2-append")
            }
            if (key.startsWith("sessions/rollout-") && chunk.includes("dispose-event")) {
                timeline.push("history-flush-start")
                historyFlushStarted.resolve()
                await releaseHistoryFlush.promise
                timeline.push("history-flush-end")
            }
            return basePersistence.append(key, chunk, options)
        },
    }

    const lock = createMemorySessionLock()
    const baseLife = createAgentLifeFromPersistence(createMemoryPersistence())
    let releaseCount = 0
    const life = {
        ...baseLife,
        async release(id: string, ownerId: string) {
            releaseCount++
            timeline.push(`owner-release-${releaseCount}`)
            await baseLife.release?.(id, ownerId)
            if (releaseCount === 2) secondOwnerReleased.resolve()
        },
    }

    let agentIndex = 0
    const prompts: string[] = []

    class TestAgent extends AbstractAgent {
        private listener?: (event: AgentEvent) => void
        private readonly index: number
        constructor(id: string, index: number) {
            super(id)
            this.index = index
        }
        protected override async sendUserInput() {}
        protected override async handleControlInput() {}
        override subscribe(listener: (event: AgentEvent) => void) {
            this.listener = listener
            return () => { this.listener = undefined }
        }
        override async handleInput(input: UserOperation) {
            if (input.kind === "user-input") {
                prompts.push(input.prompt)
                if (input.prompt === "after-shutdown") {
                    secondPromptHandled.resolve()
                }
            }
        }
        override async waitForEnd() {}
        protected override async doDispose() {
            if (this.index === 1) {
                timeline.push("dispose-1-start")
                disposalStarted.resolve()
                await releaseDisposal.promise
                this.listener?.({
                    type: "run.ended",
                    id: "dispose-event",
                    sessionId: this.id,
                    runId: "r1",
                    seq: 1,
                    timestamp: 0,
                    payload: {status: "succeeded"},
                })
                timeline.push("dispose-1-end")
            }
        }
    }

    const pod1 = new SessionManager(
        createSessionStoreFromPersistence(persistence),
        life,
        async id => new TestAgent(id, ++agentIndex),
        undefined,
        {lock},
    )
    const pod2 = new SessionManager(
        createSessionStoreFromPersistence(persistence),
        life,
        async id => new TestAgent(id, ++agentIndex),
        undefined,
        {lock},
    )

    await pod1.submit(userInput("first"))
    await disposalStarted.promise

    // Owner 1 now holds the shutdown lock after empty final recall and is mid-disposal.
    let secondSubmitResolved = false
    const secondSubmit = pod2.submit(userInput("after-shutdown")).then(() => {
        secondSubmitResolved = true
    })

    await sleep(30)
    assert.equal(secondSubmitResolved, false)
    assert.equal(timeline.includes("submit-2-write"), false)
    assert.equal(timeline.includes("submit-2-append"), false)

    // Finish disposal, but keep history flush blocked: submit 2 MUST still be blocked!
    releaseDisposal.resolve()
    await historyFlushStarted.promise
    await sleep(30)
    assert.equal(secondSubmitResolved, false)
    assert.equal(timeline.includes("submit-2-write"), false)

    // Unblock history flush -> owner 1 releases ownership & lock -> submit 2 proceeds and starts owner 2!
    releaseHistoryFlush.resolve()
    await secondSubmit
    await secondPromptHandled.promise
    await secondOwnerReleased.promise

    assert.deepEqual(prompts, ["first", "after-shutdown"])
    assert.equal(agentIndex, 2)
    assert.deepEqual(timeline.slice(0, 6), [
        "dispose-1-start",
        "dispose-1-end",
        "history-flush-start",
        "history-flush-end",
        "owner-release-1",
        "submit-2-write",
    ])
})

test("concurrent submissions waiting behind shutdown create at most one successor agent", {timeout: 5_000}, async () => {
    const persistence = createMemoryPersistence()
    const lock = createMemorySessionLock()
    const baseLife = createAgentLifeFromPersistence(createMemoryPersistence())

    const disposalStarted = Promise.withResolvers<void>()
    const releaseDisposal = Promise.withResolvers<void>()
    const allowSuccessorFinish = Promise.withResolvers<void>()
    const allSuccessorPromptsHandled = Promise.withResolvers<void>()

    const distinctOwners = new Set<string>()
    const life = {
        ...baseLife,
        async report(id: string, ownerId: string) {
            distinctOwners.add(ownerId)
            await baseLife.report(id, ownerId)
        },
    }

    let creations = 0
    const handledPrompts: string[] = []
    const expectedSuccessors = ["s1", "s2", "s3", "s4", "s5"]

    class TestAgent extends AbstractAgent {
        private readonly index: number
        constructor(id: string, index: number) {
            super(id)
            this.index = index
        }
        protected override async sendUserInput() {}
        protected override async handleControlInput() {}
        override subscribe() { return () => {} }
        override async waitForEnd() {
            if (this.index === 2) {
                await allowSuccessorFinish.promise
            }
        }
        override async handleInput(input: UserOperation) {
            if (input.kind === "user-input") {
                handledPrompts.push(input.prompt)
                if (expectedSuccessors.every(p => handledPrompts.includes(p))) {
                    allSuccessorPromptsHandled.resolve()
                }
            }
        }
        protected override async doDispose() {
            if (this.index === 1) {
                disposalStarted.resolve()
                await releaseDisposal.promise
            }
        }
    }

    const createPod = () => new SessionManager(
        createSessionStoreFromPersistence(persistence),
        life,
        async id => new TestAgent(id, ++creations),
        undefined,
        {lock},
    )

    const podA = createPod()
    const podB = createPod()
    const podC = createPod()

    await podA.submit(userInput("initial"))
    await disposalStarted.promise

    // Fire 5 concurrent submissions across 3 Pods while Owner 1 is disposing under lock.
    const submissions = Promise.all([
        podA.submit(userInput("s1")),
        podB.submit(userInput("s2")),
        podC.submit(userInput("s3")),
        podB.submit(userInput("s4")),
        podA.submit(userInput("s5")),
    ])

    await sleep(25)
    assert.equal(creations, 1)

    releaseDisposal.resolve()
    await submissions
    await allSuccessorPromptsHandled.promise
    allowSuccessorFinish.resolve()

    // Only ONE successor owner and ONE successor agent were created across all 5 concurrent submissions!
    assert.equal(distinctOwners.size, 2)
    assert.equal(creations, 2)
    assert.deepEqual(handledPrompts.slice().sort(), ["initial", ...expectedSuccessors].sort())

    // Wait for successor to finish cleanly.
    await podA.close("race-session")
    await podB.close("race-session")
    await podC.close("race-session")
})

test("agent startup failure surfaces via failure reporting without failing submit or replaying into a later generation", {timeout: 5_000}, async () => {
    const persistence = createMemoryPersistence()
    const lock = createMemorySessionLock()
    const baseLife = createAgentLifeFromPersistence(createMemoryPersistence())
    const firstOwnerReleased = Promise.withResolvers<void>()
    const secondPromptHandled = Promise.withResolvers<void>()
    const secondOwnerReleased = Promise.withResolvers<void>()

    let releaseCount = 0
    const life = {
        ...baseLife,
        async release(id: string, ownerId: string) {
            releaseCount++
            await baseLife.release?.(id, ownerId)
            if (releaseCount === 1) firstOwnerReleased.resolve()
            if (releaseCount === 2) secondOwnerReleased.resolve()
        },
    }

    const reportedErrors: unknown[][] = []
    const originalConsoleError = console.error
    console.error = (...args: unknown[]) => {
        reportedErrors.push(args)
    }

    let attempts = 0
    const handledPrompts: string[] = []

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
                if (input.prompt === "later-generation") secondPromptHandled.resolve()
            }
        }
    }

    try {
        const manager = new SessionManager(
            createSessionStoreFromPersistence(persistence),
            life,
            async id => {
                attempts++
                if (attempts === 1) {
                    throw new Error("simulated startup failure")
                }
                return new TestAgent(id)
            },
            undefined,
            {lock},
        )

        // submit() succeeds once durably enqueued even though agent startup will fail asynchronously.
        await manager.submit(userInput("lost-on-startup-failure"))
        await firstOwnerReleased.promise
        // Give the failure-reporting catch handler a microtask to log.
        await sleep(10)

        assert.ok(
            reportedErrors.some(args => args.some(arg => String(arg).includes("simulated startup failure"))),
            "Expected startup failure to surface through existing console.error failure-reporting path",
        )
        assert.equal(await life.alive("race-session"), false)

        // Later generation takes over and must NOT replay the earlier failed generation's message.
        await manager.submit(userInput("later-generation"))
        await secondPromptHandled.promise
        await secondOwnerReleased.promise

        assert.equal(attempts, 2)
        assert.deepEqual(handledPrompts, ["later-generation"])
    } finally {
        console.error = originalConsoleError
    }
})

test("concurrent initialization of 3 distinct OhMyPi sessions succeeds without Main registry collision", {timeout: 10_000}, async t => {
    if (typeof Bun === "undefined") {
        t.skip("@oh-my-pi/pi-coding-agent ships raw TypeScript under node_modules requiring Bun")
        return
    }
    const {CreateOhMyPiAgent} = await import("../src/agent/oh-my-pi/index.ts")
    const options = {
        cwd: process.cwd(),
        setting: {
            revision: 1,
            protocol: "openai-responses" as const,
            baseurl: "https://example.invalid/v1",
            model: "custom-model",
            contextWindow: 128_000,
            maxTokens: 4_096,
            thinkingLevel: "none" as const,
        },
    }
    const credentials = {apiKey: "sk-test-concurrent"}

    const agents = await Promise.all([
        CreateOhMyPiAgent("concurrent-s1", options, [], credentials),
        CreateOhMyPiAgent("concurrent-s2", options, [], credentials),
        CreateOhMyPiAgent("concurrent-s3", options, [], credentials),
    ])

    try {
        assert.equal(agents.length, 3)
    } finally {
        await Promise.all(agents.map(agent => agent.dispose()))
    }
})

test("custom lock release() failure after durable enqueue does not fail submit() or mask enqueue errors", {timeout: 5_000}, async () => {
    const persistence = createMemoryPersistence()
    const baseLock = createMemorySessionLock()
    const life = createAgentLifeFromPersistence(persistence)

    const handledPrompts: string[] = []
    const handled = Promise.withResolvers<void>()
    const originalConsoleError = console.error
    console.error = () => {}

    // Custom lock whose release() throws on the first submit (simulating lost unlock response).
    let failNextRelease = true
    const flakyLock: SessionLock = {
        async acquire(sessionId, options) {
            const lease = await baseLock.acquire(sessionId, options)
            return {
                sessionId: lease.sessionId,
                fencingToken: lease.fencingToken,
                async release() {
                    await lease.release()
                    if (failNextRelease) {
                        failNextRelease = false
                        throw new Error("simulated lost unlock response")
                    }
                },
            }
        },
    }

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
                handled.resolve()
            }
        }
    }

    try {
        const manager = new SessionManager(
            createSessionStoreFromPersistence(persistence),
            life,
            async id => new TestAgent(id),
            undefined,
            {lock: flakyLock},
        )

        // Durable enqueue succeeded: release() throwing must NOT cause submit() to reject!
        await manager.submit(userInput("accepted-despite-release-error"))
        await handled.promise
        await manager.close("race-session")
        assert.deepEqual(handledPrompts, ["accepted-despite-release-error"])

        // When enqueue itself fails AND release() also throws, submit() preserves SubmissionError.
        failNextRelease = true
        const brokenPersistence: Persistence = {
            async read() { return undefined },
            async waitAndRead() { return undefined },
            async write() { throw new Error("write boom") },
            async append() { throw new Error("append boom") },
            async fence() {},
        }
        const brokenManager = new SessionManager(
            createSessionStoreFromPersistence(brokenPersistence),
            life,
            async () => { throw new Error("should not start") },
            undefined,
            {lock: flakyLock},
        )
        await assert.rejects(
            () => brokenManager.submit(userInput("must-preserve-submission-error")),
            error => {
                assert.ok(error instanceof SubmissionError)
                assert.equal(error.submitted, false)
                assert.equal(error.reason, "persistence-error")
                return true
            },
        )
    } finally {
        console.error = originalConsoleError
    }
})

test("custom lock release() failure during final-recall recreate branch does not abort active owner", {timeout: 5_000}, async () => {
    const persistence = createMemoryPersistence()
    const baseLock = createMemorySessionLock()
    const life = createAgentLifeFromPersistence(persistence)
    const originalConsoleError = console.error
    console.error = () => {}

    const firstTurnEnding = Promise.withResolvers<void>()
    const allowFinalRecall = Promise.withResolvers<void>()
    const secondPromptHandled = Promise.withResolvers<void>()
    const prompts: string[] = []
    let acquireCount = 0

    // Acquire #1 = first submit, #2 = second submit, #3 = Owner 1's inspectFinalPendingUnderLock (hasMore = true)!
    const flakyRecreateLock: SessionLock = {
        async acquire(sessionId, options) {
            const callNum = ++acquireCount
            const lease = await baseLock.acquire(sessionId, options)
            return {
                sessionId: lease.sessionId,
                fencingToken: lease.fencingToken,
                async release() {
                    await lease.release()
                    if (callNum === 3) {
                        throw new Error("simulated lost unlock response on final-recall recreate")
                    }
                },
            }
        },
    }

    let waitCalls = 0
    class TestAgent extends AbstractAgent {
        constructor(id: string) { super(id) }
        protected override async sendUserInput() {}
        protected override async handleControlInput() {}
        override subscribe() { return () => {} }
        protected override async doDispose() {}
        override async waitForEnd() {
            waitCalls++
            if (waitCalls === 2) {
                firstTurnEnding.resolve()
                await allowFinalRecall.promise
            }
        }
        override async handleInput(input: UserOperation) {
            if (input.kind === "user-input") {
                prompts.push(input.prompt)
                if (input.prompt === "second-recreate") secondPromptHandled.resolve()
            }
        }
    }

    try {
        const manager = new SessionManager(
            createSessionStoreFromPersistence(persistence),
            life,
            async id => new TestAgent(id),
            undefined,
            {lock: flakyRecreateLock},
        )

        await manager.submit(userInput("first"))
        await firstTurnEnding.promise
        await manager.submit(userInput("second-recreate"))
        allowFinalRecall.resolve()

        await secondPromptHandled.promise
        await manager.close("race-session")
        assert.deepEqual(prompts, ["first", "second-recreate"])
    } finally {
        allowFinalRecall.resolve()
        console.error = originalConsoleError
    }
})
