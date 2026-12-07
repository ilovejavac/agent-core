import assert from "node:assert/strict"
import {mkdtemp, rm} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join} from "node:path"
import test from "node:test"
import {setTimeout as sleep} from "node:timers/promises"
import {
    SessionLockTimeoutError,
    StaleFencingTokenError,
    createManagerBuilder,
    type AgentEvent,
    type Submission,
} from "../src/index.ts"
import {
    DEFAULT_LOCK_TIMEOUT_MS,
    createAgentLifeFromPersistence,
    createMemoryPersistence,
    createMemorySessionLock,
    createSessionStoreFromPersistence,
    historyStorageKey,
    pendingStorageKey,
} from "../src/agent/store/index.ts"

const sampleSubmission = (session: string, prompt: string): Submission => ({
    session,
    options: {
        cwd: ".",
        setting: {
            revision: 1,
            protocol: "openai-responses",
            model: "test",
            contextWindow: 100,
            maxTokens: 100,
            thinkingLevel: "none",
        },
    },
    operation: {
        kind: "user-input",
        mode: "aside",
        prompt,
        attachments: [],
        mentions: [],
    },
})

const sampleEvent = (sessionId: string, seq: number): AgentEvent => ({
    type: "run.started",
    id: `event-${seq}`,
    sessionId,
    runId: "run",
    seq,
    timestamp: 0,
    payload: null,
})

test("agent life only releases the current owner", async () => {
    const life = createAgentLifeFromPersistence(createMemoryPersistence())
    assert.ok(life.release)
    assert.equal(await life.alive("session"), false)

    await life.report("session", "old-owner")
    await life.report("session", "current-owner")
    await life.release("session", "old-owner")
    assert.equal(await life.alive("session"), "current-owner")
    assert.equal(await life.alive("other-session"), false)

    await life.release("session", "current-owner")
    assert.equal(await life.alive("session"), false)
})

test("in-process session lock enforces per-session exclusion, monotonic tokens, timeout, and abort", async () => {
    const lock = createMemorySessionLock()
    const leaseA1 = await lock.acquire("session-a")
    const leaseB1 = await lock.acquire("session-b")
    assert.ok(leaseA1.fencingToken >= 1)
    assert.ok(leaseB1.fencingToken > leaseA1.fencingToken)

    // Zero timeout rejects immediately when held, succeeds when free.
    await assert.rejects(() => lock.acquire("session-a", {timeoutMs: 0}), SessionLockTimeoutError)
    const leaseC1 = await lock.acquire("session-c", {timeoutMs: 0})
    await leaseC1.release()

    // Timeout waiter must not acquire the lock after releasing.
    let timedOutGranted = false
    const timedOutWait = lock.acquire("session-a", {timeoutMs: 30}).then(lease => {
        timedOutGranted = true
        return lease
    })
    await assert.rejects(() => timedOutWait, SessionLockTimeoutError)

    // Aborted waiter must not acquire the lock after releasing.
    const controller = new AbortController()
    let abortedGranted = false
    const abortedWait = lock.acquire("session-a", {signal: controller.signal}).then(lease => {
        abortedGranted = true
        return lease
    })
    controller.abort()
    await assert.rejects(() => abortedWait, SessionLockTimeoutError)

    // Legitimate waiter queued after cancelled waiters receives the next token in order.
    const nextWait = lock.acquire("session-a", {timeoutMs: 500})
    await leaseA1.release()
    await leaseA1.release() // Idempotent release.
    const leaseA2 = await nextWait
    assert.ok(leaseA2.fencingToken > leaseB1.fencingToken)
    assert.equal(timedOutGranted, false)
    assert.equal(abortedGranted, false)

    await leaseA2.release()
    await leaseB1.release()
    await sleep(40)
    assert.equal(timedOutGranted, false)
    assert.equal(abortedGranted, false)
})

test("persistence-backed agent life enforces owner-scoped release, active listing, and TTL expiry", async () => {
    const persistence = createMemoryPersistence()
    const life = createAgentLifeFromPersistence(persistence, {ttlMs: 40})

    assert.equal(await life.alive("s1"), false)
    assert.deepEqual(await life.getActiveSessions?.(), [])

    await life.report("s1", "owner-1")
    await life.report("s2", "owner-2")
    assert.equal(await life.alive("s1"), "owner-1")
    assert.deepEqual(
        (await life.getActiveSessions?.())?.sort((a, b) => a.sessionId.localeCompare(b.sessionId)),
        [
            {sessionId: "s1", ownerId: "owner-1"},
            {sessionId: "s2", ownerId: "owner-2"},
        ],
    )

    // Releasing with a stale ownerId does not clear the newer owner.
    await life.report("s1", "owner-1b", 2)
    await life.release?.("s1", "owner-1")
    assert.equal(await life.alive("s1"), "owner-1b")

    // Late heartbeat renewal from an old owner must NOT overwrite the newer owner.
    assert.equal(await life.renew("s1", "owner-1", 1), false)
    assert.equal(await life.alive("s1"), "owner-1b")
    assert.equal(await life.renew("s1", "owner-1b", 2), true)
    assert.equal(await life.alive("s1"), "owner-1b")

    // Stale claim with lower fencing token must reject and leave newer owner intact.
    await assert.rejects(() => life.report("s1", "owner-1", 1), StaleFencingTokenError)
    assert.equal(await life.alive("s1"), "owner-1b")

    await life.release?.("s1", "owner-1b")
    assert.equal(await life.alive("s1"), false)
    // Renew after release must not resurrect the released owner.
    assert.equal(await life.renew("s1", "owner-1b", 2), false)
    assert.equal(await life.alive("s1"), false)

    // Special Object.prototype property names like "__proto__" and "constructor" work normally.
    for (const trickyId of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
        await life.report(trickyId, `owner-${trickyId}`, 10)
        assert.equal(await life.alive(trickyId), `owner-${trickyId}`)
        assert.equal(await life.renew(trickyId, `owner-${trickyId}`, 10), true)
    }
    const activeTricky = await life.getActiveSessions?.()
    assert.deepEqual(
        activeTricky?.map(s => s.sessionId).sort(),
        ["__proto__", "constructor", "hasOwnProperty", "s2", "toString"],
    )
    for (const trickyId of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
        await life.release?.(trickyId, `owner-${trickyId}`)
        assert.equal(await life.alive(trickyId), false)
    }
    assert.deepEqual(await life.getActiveSessions?.(), [{sessionId: "s2", ownerId: "owner-2"}])

    // Unreleased entries expire after ttlMs.
    await sleep(55)
    assert.equal(await life.alive("s2"), false)
    assert.deepEqual(await life.getActiveSessions?.(), [])
})

test("manager builder composes local defaults and combined or separate persistence adapters", async t => {
    const dir = await mkdtemp(join(tmpdir(), "agent-core-builder-"))
    t.after(() => rm(dir, {recursive: true, force: true}))

    assert.equal(DEFAULT_LOCK_TIMEOUT_MS, 5_000)
    assert.throws(() => createManagerBuilder(dir).lockTimeout(-1), RangeError)
    assert.throws(() => createManagerBuilder(dir).lockTimeout(Number.NaN), RangeError)

    // Default local memory (no dir) and file-backed (with dir) builders.
    const memoryDefault = createManagerBuilder().build()
    assert.deepEqual(await memoryDefault.getActiveSessions(), [])
    const fileDefault = createManagerBuilder(dir).build()
    assert.deepEqual(await fileDefault.getActiveSessions(), [])

    // Single combined persistence shared across history, pending, and life.
    const combined = createMemoryPersistence()
    const combinedManager = createManagerBuilder()
        .persistence(combined)
        .lock(createMemorySessionLock())
        .lockTimeout(1_000)
        .build()
    assert.deepEqual(await combinedManager.getActiveSessions(), [])

    // Separate history, pending, and life persistence adapters.
    const historyP = createMemoryPersistence()
    const pendingP = createMemoryPersistence()
    const lifeP = createMemoryPersistence()
    const splitManager = createManagerBuilder()
        .persistence({history: historyP, pending: pendingP, life: lifeP})
        .build()
    assert.deepEqual(await splitManager.getActiveSessions(), [])

    // Separate persistences isolate history and pending keys cleanly.
    const splitStore = createSessionStoreFromPersistence({history: historyP, pending: pendingP})
    await splitStore.fenceSession("s-split", 3)
    await splitStore.enqueueForNewOwner(sampleSubmission("s-split", "hi"), {generation: "g3", fencingToken: 3})
    await splitStore.appendHistoryFenced("s-split", sampleEvent("s-split", 1), 3)
    assert.ok(await pendingP.read(pendingStorageKey("s-split")))
    assert.equal(await historyP.read(pendingStorageKey("s-split")), undefined)
    assert.ok(await historyP.read(historyStorageKey("s-split")))
    assert.equal(await pendingP.read(historyStorageKey("s-split")), undefined)

    // Stale token (2 < 3) is blocked on BOTH separate persistence instances!
    await assert.rejects(
        () => splitStore.appendHistoryFenced("s-split", sampleEvent("s-split", 2), 2),
        StaleFencingTokenError,
    )
    await assert.rejects(
        () => splitStore.recallForOwner("s-split", {generation: "g2", fencingToken: 2}),
        StaleFencingTokenError,
    )

    // Legacy or malformed Persistence adapters missing waitAndRead() fail explicitly
    // instead of being silently ignored as empty { history?, pending?, life? } configs!
    const legacyObjectAdapter = {
        async read() { return undefined },
        async write() { return {version: "1"} },
        async append() { return {version: "1"} },
    }
    class LegacyClassAdapter {
        async read() { return undefined }
        async write() { return {version: "1"} }
        async append() { return {version: "1"} }
    }

    assert.throws(
        () => createManagerBuilder().persistence(legacyObjectAdapter as unknown as Parameters<ReturnType<typeof createManagerBuilder>["persistence"]>[0]),
        /missing required method "waitAndRead\(\)"/,
    )
    assert.throws(
        () => createManagerBuilder().persistence(new LegacyClassAdapter() as unknown as Parameters<ReturnType<typeof createManagerBuilder>["persistence"]>[0]),
        /missing required method "waitAndRead\(\)"/,
    )
    assert.throws(
        () => createManagerBuilder().persistence({pending: legacyObjectAdapter as unknown as typeof combined}),
        /Invalid pending Persistence adapter: missing required method "waitAndRead\(\)"/,
    )
    assert.throws(
        () => createManagerBuilder().persistence({typoKey: combined} as unknown as Parameters<ReturnType<typeof createManagerBuilder>["persistence"]>[0]),
        TypeError,
    )
    assert.throws(
        () => createSessionStoreFromPersistence(legacyObjectAdapter as unknown as typeof combined),
        /missing required method "waitAndRead\(\)"/,
    )
})
