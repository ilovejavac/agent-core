import assert from "node:assert/strict"
import fsp, {mkdtemp, readFile, rm} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join} from "node:path"
import test from "node:test"
import {setTimeout as sleep} from "node:timers/promises"
import {
    SessionLockTimeoutError,
    SubmissionError,
    type Persistence,
    type UserOperation,
} from "../src/index.ts"
import {AbstractAgent} from "../src/agent/core.ts"
import {
    createAgentLifeFromPersistence,
    createFilePersistence,
    createMemoryPersistence,
    createMemorySessionLock,
    createSessionStoreFromPersistence,
    pendingStorageKey,
} from "../src/agent/store/index.ts"
import {SessionManager} from "../src/session-manager.ts"
import {userInput} from "./helpers/session-fixtures.ts"

test("lock timeout and persistence append failure reject as not-submitted without queueing in background", {timeout: 5_000}, async () => {
    const persistence = createMemoryPersistence()
    const lock = createMemorySessionLock()
    const life = createAgentLifeFromPersistence(createMemoryPersistence())

    let creations = 0
    const manager = new SessionManager(
        createSessionStoreFromPersistence(persistence),
        life,
        async () => {
            creations++
            throw new Error("must not start agent on failed submit")
        },
        undefined,
        {lock, lockTimeoutMs: 40},
    )

    // Hold the session lock longer than lockTimeoutMs.
    const heldLease = await lock.acquire("race-session")
    await assert.rejects(
        () => manager.submit(userInput("timed-out-message")),
        error => {
            assert.ok(error instanceof SubmissionError)
            assert.equal(error.submitted, false)
            assert.equal(error.reason, "lock-timeout")
            assert.ok(error.cause instanceof SessionLockTimeoutError)
            return true
        },
    )

    // Release the lock and wait: timed-out submission must NEVER enqueue later or start an owner!
    await heldLease.release()
    await sleep(60)
    assert.equal(await persistence.read(pendingStorageKey("race-session")), undefined)
    assert.equal(creations, 0)
    assert.equal(await life.alive("race-session"), false)

    // Append/write persistence failure also returns explicit not-submitted error and leaves no owner.
    const failingPersistence: Persistence = {
        async read() { return undefined },
        async waitAndRead() { return undefined },
        async write() { throw new Error("disk full") },
        async append() { throw new Error("disk full") },
        async fence() {},
    }
    const failingManager = new SessionManager(
        createSessionStoreFromPersistence(failingPersistence),
        life,
        async () => {
            creations++
            throw new Error("must not start agent on persistence failure")
        },
        undefined,
        {lock},
    )
    await assert.rejects(
        () => failingManager.submit(userInput("append-failed-message")),
        error => {
            assert.ok(error instanceof SubmissionError)
            assert.equal(error.submitted, false)
            assert.equal(error.reason, "persistence-error")
            return true
        },
    )
    assert.equal(creations, 0)
    assert.equal(await life.alive("race-session"), false)
})

test("file-backed pending records survive restart without credentials and stale generations are cleaned on takeover", {timeout: 5_000}, async t => {
    const dir = await mkdtemp(join(tmpdir(), "agent-core-stale-gen-"))
    t.after(() => rm(dir, {recursive: true, force: true}))

    const sessionId = "restart/session:A"
    const startupBlocked = Promise.withResolvers<void>()
    const handledAfterRestart: string[] = []
    const handled = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()

    // Process 1: durably enqueue a submission whose agent never completes before simulated crash.
    const manager1 = new SessionManager(
        createSessionStoreFromPersistence(createFilePersistence(dir)),
        createAgentLifeFromPersistence(createMemoryPersistence()),
        async () => {
            startupBlocked.resolve()
            // Simulate process dying before consuming the queued record.
            return await new Promise<never>(() => {})
        },
    )

    await manager1.submit(userInput("stale-before-crash", sessionId, "sk-must-not-persist"))
    await startupBlocked.promise

    // Verify pending file exists on disk under pending/, contains the record + generation, and NEVER contains credentials.
    const pendingRelPath = pendingStorageKey(sessionId)
    assert.ok(pendingRelPath.startsWith("pending/"))
    const diskBeforeRestart = await readFile(join(dir, pendingRelPath), "utf8")
    assert.match(diskBeforeRestart, /stale-before-crash/)
    assert.match(diskBeforeRestart, /"generation":/)
    assert.doesNotMatch(diskBeforeRestart, /sk-must-not-persist/)

    // Process 2 (fresh FilePersistence, fresh AgentLife, fresh SessionLock on the same directory).
    const baseLife2 = createAgentLifeFromPersistence(createMemoryPersistence())
    const life2 = {
        ...baseLife2,
        async release(id: string, ownerId: string) {
            await baseLife2.release?.(id, ownerId)
            released.resolve()
        },
    }

    class RecoveryAgent extends AbstractAgent {
        constructor(id: string) { super(id) }
        protected override async sendUserInput() {}
        protected override async handleControlInput() {}
        override subscribe() { return () => {} }
        override async waitForEnd() {}
        protected override async doDispose() {}
        override async handleInput(input: UserOperation) {
            if (input.kind === "user-input") {
                handledAfterRestart.push(input.prompt)
                handled.resolve()
            }
        }
    }

    const manager2 = new SessionManager(
        createSessionStoreFromPersistence(createFilePersistence(dir)),
        life2,
        async id => new RecoveryAgent(id),
    )

    await manager2.submit(userInput("fresh-after-restart", sessionId, "sk-fresh-runtime-only"))
    await handled.promise
    await released.promise

    assert.deepEqual(handledAfterRestart, ["fresh-after-restart"])
    const diskAfterTakeover = await readFile(join(dir, pendingRelPath), "utf8")
    assert.doesNotMatch(diskAfterTakeover, /stale-before-crash/)
    assert.doesNotMatch(diskAfterTakeover, /sk-fresh-runtime-only/)
})

test("failed submit due to fsync error is not consumed and retrying delivers exactly once", {timeout: 5_000}, async t => {
    const dir = await mkdtemp(join(tmpdir(), "agent-core-submit-fsync-"))
    t.after(() => rm(dir, {recursive: true, force: true}))

    const persistence = createFilePersistence(dir)
    const lock = createMemorySessionLock()
    const life = createAgentLifeFromPersistence(persistence)

    const handledPrompts: string[] = []
    const firstHandled = Promise.withResolvers<void>()
    const retryHandled = Promise.withResolvers<void>()
    const releaseAgent = Promise.withResolvers<void>()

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
                if (input.prompt === "first-ok") firstHandled.resolve()
                if (input.prompt === "second-msg") retryHandled.resolve()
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

    const originalOpen = fsp.open
    let failNextPendingSync = false
    fsp.open = (async (...args: Parameters<typeof fsp.open>) => {
        const handle = await originalOpen(...args)
        const pathArg = String(args[0])
        if (pathArg.includes(`${join(dir, "pending")}`)) {
            const originalSync = handle.sync.bind(handle)
            handle.sync = async () => {
                if (failNextPendingSync) {
                    failNextPendingSync = false
                    throw Object.assign(new Error("simulated pending fsync EIO"), {code: "EIO"})
                }
                return originalSync()
            }
        }
        return handle
    }) as typeof fsp.open

    try {
        await manager.submit(userInput("first-ok"))
        await firstHandled.promise

        // Trigger fsync failure on the active-owner append path.
        failNextPendingSync = true
        await assert.rejects(
            () => manager.submit(userInput("second-msg")),
            error => {
                assert.ok(error instanceof SubmissionError)
                assert.equal(error.submitted, false)
                assert.equal(error.reason, "persistence-error")
                return true
            },
        )

        // Wait a bit: the failed submission MUST NOT be observed by the running consumer.
        await sleep(60)
        assert.deepEqual(handledPrompts, ["first-ok"])

        // Caller safely retries: message is now durably accepted and handled exactly once.
        await manager.submit(userInput("second-msg"))
        await retryHandled.promise
        await sleep(40)
        assert.deepEqual(handledPrompts, ["first-ok", "second-msg"])
    } finally {
        fsp.open = originalOpen
        releaseAgent.resolve()
        await manager.close("race-session")
    }
})
