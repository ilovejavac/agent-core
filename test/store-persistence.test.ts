import assert from "node:assert/strict"
import fsp, {mkdtemp, readFile, rm, writeFile} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join} from "node:path"
import test from "node:test"
import {
    PersistenceConflictError,
    StaleFencingTokenError,
    type AgentEvent,
    type Submission,
} from "../src/index.ts"
import {
    createFilePersistence,
    createHistoryStoreFromPersistence,
    createMemoryPersistence,
    createSessionStoreFromPersistence,
    encodeSessionStorageKey,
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

test("file history appends concurrent events in order and repairs an incomplete tail", async t => {
    const directory = await mkdtemp(join(tmpdir(), "agent-core-history-"))
    t.after(() => rm(directory, {recursive: true, force: true}))
    const store = createHistoryStoreFromPersistence(createFilePersistence(directory))
    const filename = join(directory, historyStorageKey("session"))
    const events = [1, 2, 3].map(seq => sampleEvent("session", seq))

    assert.deepEqual(await store.load_history_from_store("missing"), [])
    await fsp.mkdir(join(directory, "sessions"), {recursive: true})
    await writeFile(filename, `${JSON.stringify(events[0])}\n{"incomplete":`)
    assert.deepEqual(await store.load_history_from_store("session"), events.slice(0, 1))

    await Promise.all(events.slice(1).map(event => store.append_history_to_store("session", event)))

    assert.deepEqual(await store.load_history_from_store("session"), events)
    assert.equal(await readFile(filename, "utf8"), events.map(event => `${JSON.stringify(event)}\n`).join(""))
})

test("session storage key encoding is safe, injective, and case-collision-free", () => {
    assert.equal(encodeSessionStorageKey("session"), "session")
    assert.equal(historyStorageKey("session"), "sessions/rollout-session.jsonl")
    assert.equal(pendingStorageKey("session"), "pending/session.jsonl")

    const ids = [
        "",
        "%",
        ".",
        "..",
        "session",
        "Session",
        "../escape",
        "a/b",
        "a%2Fb",
        "@agent-core/close/uuid-1",
        "a".repeat(250),
        `${"a".repeat(249)}b`,
    ]
    const encoded = ids.map(encodeSessionStorageKey)
    assert.equal(new Set(encoded).size, ids.length)
    assert.equal(new Set(encoded.map(value => value.toLowerCase())).size, ids.length)
    for (const segment of encoded) {
        assert.doesNotMatch(segment, /[/\\]/)
        assert.notEqual(segment, ".")
        assert.notEqual(segment, "..")
        assert.ok(segment.length <= 160)
    }
})

test("long 199- and 200-byte ASCII session IDs write history and pending files without ENAMETOOLONG", async t => {
    const dir = await mkdtemp(join(tmpdir(), "agent-core-long-id-"))
    t.after(() => rm(dir, {recursive: true, force: true}))

    const persistence = createFilePersistence(dir)
    const store = createSessionStoreFromPersistence(persistence)

    for (const len of [199, 200, 250, 300]) {
        const sessionId = "s".repeat(len)
        // Seed an incomplete history tail so appendHistoryFenced exercises temp-file write + rename.
        const histFile = join(dir, historyStorageKey(sessionId))
        await fsp.mkdir(join(dir, "sessions"), {recursive: true})
        await writeFile(histFile, `${JSON.stringify(sampleEvent(sessionId, 1))}\n{"partial":`)

        await store.appendHistoryFenced(sessionId, sampleEvent(sessionId, 2), 1)
        const loaded = await store.load_history_from_store(sessionId)
        assert.deepEqual(loaded.map(e => e.seq), [1, 2])

        await store.enqueueForNewOwner(sampleSubmission(sessionId, `prompt-${len}`), {
            generation: `gen-${len}`,
            fencingToken: 1,
        })
        const recalled = await store.recallForOwner(sessionId, {generation: `gen-${len}`, fencingToken: 1})
        assert.equal(recalled.length, 1)
    }
})

test("file persistence rolls back uncommitted appended bytes when fsync fails", async t => {
    const dir = await mkdtemp(join(tmpdir(), "agent-core-fsync-fail-"))
    t.after(() => rm(dir, {recursive: true, force: true}))

    const persistence = createFilePersistence(dir)
    const originalOpen = fsp.open
    let failNextSync = false

    fsp.open = (async (...args: Parameters<typeof fsp.open>) => {
        const handle = await originalOpen(...args)
        const originalSync = handle.sync.bind(handle)
        handle.sync = async () => {
            if (failNextSync) {
                failNextSync = false
                throw Object.assign(new Error("simulated fsync EIO"), {code: "EIO"})
            }
            return originalSync()
        }
        return handle
    }) as typeof fsp.open

    try {
        // 1. Failing fsync on a brand-new key leaves no file or readable content.
        failNextSync = true
        await assert.rejects(
            () => persistence.append("pending/new-session.jsonl", "{\"msg\":\"uncommitted\"}\n"),
            /simulated fsync EIO/,
        )
        assert.equal(await persistence.read("pending/new-session.jsonl"), undefined)

        // 2. Failing fsync on an existing key rolls back ONLY the uncommitted chunk.
        await persistence.append("pending/existing.jsonl", "{\"msg\":\"committed-1\"}\n")
        failNextSync = true
        await assert.rejects(
            () => persistence.append("pending/existing.jsonl", "{\"msg\":\"uncommitted-2\"}\n"),
            /simulated fsync EIO/,
        )
        const afterFailure = await persistence.read("pending/existing.jsonl")
        assert.equal(afterFailure?.value, "{\"msg\":\"committed-1\"}\n")

        // 3. Subsequent retry succeeds cleanly without duplicating the rolled-back line.
        await persistence.append("pending/existing.jsonl", "{\"msg\":\"retried-2\"}\n")
        const afterRetry = await persistence.read("pending/existing.jsonl")
        assert.equal(
            afterRetry?.value,
            "{\"msg\":\"committed-1\"}\n{\"msg\":\"retried-2\"}\n",
        )
    } finally {
        fsp.open = originalOpen
    }

    // 4. Failing fsync AND failing both handle.truncate and fsp.truncate STILL leaves no rejected record readable!
    const originalTruncate = fsp.truncate
    fsp.open = (async (...args: Parameters<typeof fsp.open>) => {
        const handle = await originalOpen(...args)
        const originalSync = handle.sync.bind(handle)
        handle.sync = async () => {
            if (failNextSync) {
                failNextSync = false
                throw Object.assign(new Error("simulated fsync EIO 2"), {code: "EIO"})
            }
            return originalSync()
        }
        handle.truncate = async () => {
            throw Object.assign(new Error("simulated handle truncate EIO"), {code: "EIO"})
        }
        return handle
    }) as typeof fsp.open
    fsp.truncate = (async () => {
        throw Object.assign(new Error("simulated path truncate EIO"), {code: "EIO"})
    }) as typeof fsp.truncate

    try {
        failNextSync = true
        await assert.rejects(
            () => persistence.append("pending/existing.jsonl", "{\"msg\":\"must-not-appear\"}\n"),
            /simulated fsync EIO 2/,
        )
        assert.equal(
            (await persistence.read("pending/existing.jsonl"))?.value,
            "{\"msg\":\"committed-1\"}\n{\"msg\":\"retried-2\"}\n",
        )
        // Even raw disk read sees only committed data (copy-on-write never mutated live file).
        assert.equal(
            await readFile(join(dir, "pending/existing.jsonl"), "utf8"),
            "{\"msg\":\"committed-1\"}\n{\"msg\":\"retried-2\"}\n",
        )

        // Also test >1 MiB queue/rollout file when fsync + both truncates fail:
        // neither reopening storage nor a subsequent successful append may resurrect the rejected record!
        const largePayload = `${"x".repeat(1024 * 1024 + 64)}\n`
        await persistence.write("pending/large-queue.jsonl", largePayload)
        failNextSync = true
        await assert.rejects(
            () => persistence.append("pending/large-queue.jsonl", "{\"msg\":\"large-uncommitted\"}\n"),
            /simulated fsync EIO 2/,
        )
        assert.equal((await persistence.read("pending/large-queue.jsonl"))?.value, largePayload)
        assert.equal(await readFile(join(dir, "pending/large-queue.jsonl"), "utf8"), largePayload)

        // Fresh persistence instance after reopen must NOT see the rejected record.
        const reopened = createFilePersistence(dir)
        assert.equal((await reopened.read("pending/large-queue.jsonl"))?.value, largePayload)

        // Next successful retry on the original instance must contain ONLY committed + retried!
        await persistence.append("pending/large-queue.jsonl", "{\"msg\":\"large-retried\"}\n")
        assert.equal(
            (await persistence.read("pending/large-queue.jsonl"))?.value,
            `${largePayload}{"msg":"large-retried"}\n`,
        )
        assert.equal(
            (await reopened.read("pending/large-queue.jsonl"))?.value,
            `${largePayload}{"msg":"large-retried"}\n`,
        )
    } finally {
        fsp.open = originalOpen
        fsp.truncate = originalTruncate
    }
})

test("file persistence write succeeds without error if post-rename stat fails", async t => {
    const dir = await mkdtemp(join(tmpdir(), "agent-core-post-rename-stat-"))
    t.after(() => rm(dir, {recursive: true, force: true}))

    const persistence = createFilePersistence(dir)
    const originalRename = fsp.rename
    const originalStat = fsp.stat
    let renameCompleted = false
    let failNextStat = false

    fsp.rename = (async (...args: Parameters<typeof fsp.rename>) => {
        const res = await originalRename(...args)
        renameCompleted = true
        failNextStat = true
        return res
    }) as typeof fsp.rename

    fsp.stat = (async (...args: Parameters<typeof fsp.stat>) => {
        if (failNextStat) {
            failNextStat = false
            throw Object.assign(new Error("simulated post-rename stat EIO"), {code: "EIO"})
        }
        return originalStat(...args)
    }) as typeof fsp.stat

    try {
        const written = await persistence.write("pending/post-rename.jsonl", "committed-payload\n", {
            expectedVersion: null,
        })
        assert.equal(renameCompleted, true)
        assert.ok(written.version)
        const entry = await persistence.read("pending/post-rename.jsonl")
        assert.equal(entry?.value, "committed-payload\n")
        assert.equal(entry?.version, written.version)
    } finally {
        fsp.rename = originalRename
        fsp.stat = originalStat
    }
})

for (const [label, createPersistence] of [
    ["memory", async () => ({persistence: createMemoryPersistence(), cleanup: async () => {}})],
    ["file", async () => {
        const dir = await mkdtemp(join(tmpdir(), "agent-core-persistence-"))
        return {
            persistence: createFilePersistence(dir),
            cleanup: () => rm(dir, {recursive: true, force: true}),
        }
    }],
] as const) {
    test(`${label} persistence enforces CAS writes, atomic appends, and monotonic fencing tokens`, async t => {
        const {persistence, cleanup} = await createPersistence()
        t.after(cleanup)

        assert.equal(await persistence.read("pending/s1.jsonl"), undefined)

        // expectedVersion: null succeeds only when absent.
        const first = await persistence.write("pending/s1.jsonl", "line-1\n", {
            expectedVersion: null,
            fencingToken: 1,
            fenceKey: "session/s1",
        })
        await assert.rejects(
            () => persistence.write("pending/s1.jsonl", "conflict\n", {
                expectedVersion: null,
                fencingToken: 1,
                fenceKey: "session/s1",
            }),
            PersistenceConflictError,
        )

        const afterFirst = await persistence.read("pending/s1.jsonl")
        assert.equal(afterFirst?.value, "line-1\n")
        assert.equal(afterFirst?.version, first.version)
        assert.equal(afterFirst?.fencingToken, 1)

        // Appending advances version and invalidates prior CAS token.
        const appended = await persistence.append("pending/s1.jsonl", "line-2\n", {
            fencingToken: 1,
            fenceKey: "session/s1",
        })
        assert.notEqual(appended.version, first.version)
        await assert.rejects(
            () => persistence.write("pending/s1.jsonl", "stale-cas\n", {
                expectedVersion: first.version,
                fencingToken: 1,
                fenceKey: "session/s1",
            }),
            PersistenceConflictError,
        )

        // Matching version succeeds and advances fencing high-water mark to 2.
        const second = await persistence.write("pending/s1.jsonl", "replaced\n", {
            expectedVersion: appended.version,
            fencingToken: 2,
            fenceKey: "session/s1",
        })
        assert.notEqual(second.version, appended.version)

        // Stale fencing token (1 < 2) cannot modify either pending or history sharing fenceKey.
        await assert.rejects(
            () => persistence.write("pending/s1.jsonl", "stale\n", {
                expectedVersion: second.version,
                fencingToken: 1,
                fenceKey: "session/s1",
            }),
            StaleFencingTokenError,
        )
        await assert.rejects(
            () => persistence.append("pending/s1.jsonl", "stale\n", {
                fencingToken: 1,
                fenceKey: "session/s1",
            }),
            StaleFencingTokenError,
        )
        await assert.rejects(
            () => persistence.append("rollout-s1.jsonl", "stale-event\n", {
                fencingToken: 1,
                fenceKey: "session/s1",
            }),
            StaleFencingTokenError,
        )

        const finalEntry = await persistence.read("pending/s1.jsonl")
        assert.equal(finalEntry?.value, "replaced\n")
        assert.equal(await persistence.read("rollout-s1.jsonl"), undefined)
    })

    test(`${label} persistence waitAndRead blocks without polling until version changes or signal aborts`, async t => {
        const {persistence, cleanup} = await createPersistence()
        t.after(cleanup)

        // 1. Waiting on an absent key (afterVersion: null) suspends until write/append creates it.
        const ac1 = new AbortController()
        let createdResolved = false
        const waitCreated = persistence.waitAndRead("pending/wait-1.jsonl", null, ac1.signal).then(entry => {
            createdResolved = true
            return entry
        })
        await new Promise(r => setTimeout(r, 40))
        assert.equal(createdResolved, false)

        const w1 = await persistence.append("pending/wait-1.jsonl", "first-line\n")
        const entry1 = await waitCreated
        assert.equal(createdResolved, true)
        assert.equal(entry1?.value, "first-line\n")
        assert.equal(entry1?.version, w1.version)

        // 2. Stale afterVersion returns immediately without blocking.
        const ac2 = new AbortController()
        const immediate = await persistence.waitAndRead("pending/wait-1.jsonl", null, ac2.signal)
        assert.equal(immediate?.version, w1.version)

        // 3. Matching afterVersion suspends until subsequent append advances version.
        const ac3 = new AbortController()
        let updatedResolved = false
        const waitUpdated = persistence.waitAndRead("pending/wait-1.jsonl", w1.version, ac3.signal).then(entry => {
            updatedResolved = true
            return entry
        })
        await new Promise(r => setTimeout(r, 40))
        assert.equal(updatedResolved, false)

        const w2 = await persistence.append("pending/wait-1.jsonl", "second-line\n")
        const entry2 = await waitUpdated
        assert.equal(updatedResolved, true)
        assert.equal(entry2?.value, "first-line\nsecond-line\n")
        assert.equal(entry2?.version, w2.version)

        // 4. Aborting signal resolves undefined cleanly without throwing.
        const ac4 = new AbortController()
        const waitAborted = persistence.waitAndRead("pending/wait-1.jsonl", w2.version, ac4.signal)
        setTimeout(() => ac4.abort(), 20)
        assert.equal(await waitAborted, undefined)
    })
}

test("file pending store waits without polling and wakes on writes from another local adapter", {timeout: 5_000}, async t => {
    const dir = await mkdtemp(join(tmpdir(), "agent-core-zero-poll-"))
    t.after(() => rm(dir, {recursive: true, force: true}))

    const persistence = createFilePersistence(dir)
    const store = createSessionStoreFromPersistence(persistence)
    const writer = createSessionStoreFromPersistence(createFilePersistence(dir))
    const owner = {generation: "gen-1", fencingToken: 1}

    // Enqueue and consume initial message so pending/s1.jsonl has the preserved session-owner header.
    await store.enqueueForNewOwner(sampleSubmission("s1", "initial"), owner)
    const firstBatch = await store.recallForOwner("s1", owner)
    assert.equal(firstBatch.length, 1)

    let readOpens = 0
    let statCalls = 0
    const originalOpen = fsp.open
    const originalStat = fsp.stat
    fsp.open = (async (...args: Parameters<typeof fsp.open>) => {
        if (args[1] === "r" && String(args[0]).includes("pending")) {
            readOpens++
        }
        return originalOpen(...args)
    }) as typeof fsp.open
    fsp.stat = ((...args: Parameters<typeof fsp.stat>) => {
        if (String(args[0]) === join(dir, pendingStorageKey("s1"))) statCalls++
        return originalStat(...args)
    }) as typeof fsp.stat

    try {
        const waitController = new AbortController()
        const waitingBatch = store.waitAndRecallForOwner("s1", waitController.signal, owner)

        // Wait 150ms (previously would have triggered ~6 file reads at 25ms polling interval).
        await new Promise(r => setTimeout(r, 150))
        const opensWhileIdle = readOpens
        const statsWhileIdle = statCalls
        assert.ok(opensWhileIdle <= 1, `expected at most 1 initial read open while idle, got ${opensWhileIdle}`)

        // Confirm zero additional reads over another 100ms idle window.
        await new Promise(r => setTimeout(r, 100))
        assert.equal(readOpens, opensWhileIdle)
        assert.equal(statCalls, statsWhileIdle)

        // Enqueue follow-up message: blocked waitAndRecallForOwner wakes up immediately via event.
        await writer.enqueueForActiveOwner(sampleSubmission("s1", "followup"), owner)
        const secondBatch = await waitingBatch
        assert.equal(secondBatch.length, 1)
        assert.equal(
            "operation" in secondBatch[0]! && secondBatch[0].operation.kind === "user-input"
                ? secondBatch[0].operation.prompt
                : "",
            "followup",
        )

        // Subsequent idle wait cancelled on turn completion also does zero polling reads.
        const cancelController = new AbortController()
        const cancelledWait = store.waitAndRecallForOwner("s1", cancelController.signal, owner)
        await new Promise(r => setTimeout(r, 80))
        const opensBeforeAbort = readOpens
        const statsBeforeAbort = statCalls
        cancelController.abort()
        assert.deepEqual(await cancelledWait, [])
        assert.equal(readOpens, opensBeforeAbort)
        assert.equal(statCalls, statsBeforeAbort)
    } finally {
        fsp.open = originalOpen
        fsp.stat = originalStat
    }
})

test("pending store fails fast if a custom Persistence.waitAndRead returns unchanged version without aborting", async () => {
    const brokenAdapter = {
        async read() {
            return {value: "{\"kind\":\"session-owner\",\"generation\":\"g1\",\"fencingToken\":1}\n", version: "v1"}
        },
        async waitAndRead() {
            return {value: "{\"kind\":\"session-owner\",\"generation\":\"g1\",\"fencingToken\":1}\n", version: "v1"}
        },
        async write() { return {version: "v2"} },
        async append() { return {version: "v2"} },
    }
    const store = createSessionStoreFromPersistence(brokenAdapter)
    const ac = new AbortController()
    await assert.rejects(
        () => store.waitAndRecallForOwner("s1", ac.signal, {generation: "g1", fencingToken: 1}),
        /returned unchanged version v1 without aborting/,
    )
})

test("file persistence rejects path traversal keys and survives restart under pending/", async t => {
    const dir = await mkdtemp(join(tmpdir(), "agent-core-file-restart-"))
    t.after(() => rm(dir, {recursive: true, force: true}))

    const persistence1 = createFilePersistence(dir)
    for (const badKey of ["", "../outside", "pending/../../outside", "/abs/path", "a\\b", "pending/./x"]) {
        await assert.rejects(() => persistence1.write(badKey, "x"))
    }

    const store1 = createSessionStoreFromPersistence(persistence1)
    await store1.enqueueForNewOwner(sampleSubmission("../weird/session", "survive restart"), {
        generation: "gen-1",
        fencingToken: 1,
    })

    // Simulate process restart with a brand new FilePersistence instance on the same dir.
    const persistence2 = createFilePersistence(dir)
    const pendingKey = pendingStorageKey("../weird/session")
    assert.ok(pendingKey.startsWith("pending/"))
    const rawDisk = await readFile(join(dir, pendingKey), "utf8")
    assert.match(rawDisk, /survive restart/)
    assert.match(rawDisk, /gen-1/)

    const store2 = createSessionStoreFromPersistence(persistence2)
    // Records from invalid prior generation are ignored & removed by a newer generation.
    assert.deepEqual(
        await store2.recallForOwner("../weird/session", {generation: "gen-2", fencingToken: 2}),
        [],
    )
    const afterCleanup = await persistence2.read(pendingKey)
    assert.doesNotMatch(afterCleanup?.value ?? "", /survive restart/)
})

test("file persistence maintains version and append consistency across >64 keys after buffer cache eviction", async t => {
    const dir = await mkdtemp(join(tmpdir(), "agent-core-cache-evict-"))
    t.after(() => rm(dir, {recursive: true, force: true}))

    const persistence = createFilePersistence(dir)
    const versions = new Map<string, string>()

    for (let i = 0; i < 80; i++) {
        const key = `pending/session-${i}.jsonl`
        const res = await persistence.write(key, `line-${i}-a\n`, {expectedVersion: null})
        versions.set(key, res.version)
    }

    // Earliest keys were evicted from cachedBuffer; appending & CAS must still work seamlessly.
    const appended0 = await persistence.append("pending/session-0.jsonl", "line-0-b\n")
    assert.notEqual(appended0.version, versions.get("pending/session-0.jsonl"))
    await assert.rejects(
        () => persistence.write("pending/session-0.jsonl", "stale\n", {
            expectedVersion: versions.get("pending/session-0.jsonl"),
        }),
        PersistenceConflictError,
    )
    const entry0 = await persistence.read("pending/session-0.jsonl")
    assert.equal(entry0?.value, "line-0-a\nline-0-b\n")
    assert.equal(entry0?.version, appended0.version)
})

test("file persistence wakes waiters across symlinked and real directory paths in both directions", async t => {
    const parentDir = await mkdtemp(join(tmpdir(), "agent-core-symlink-wait-"))
    t.after(() => rm(parentDir, {recursive: true, force: true}))

    const realDir = join(parentDir, "real-data")
    const symlinkDir = join(parentDir, "symlink-data")
    await fsp.mkdir(realDir, {recursive: true})
    await fsp.symlink(realDir, symlinkDir, "dir")

    const realPersistence = createFilePersistence(realDir)
    const symlinkPersistence = createFilePersistence(symlinkDir)

    // 1. Wait on symlink path before pending/ exists, write via real path -> wakes immediately!
    const ac1 = new AbortController()
    const waitViaSymlink = symlinkPersistence.waitAndRead("pending/sym-1.jsonl", null, ac1.signal)
    await new Promise(r => setTimeout(r, 20))
    const w1 = await realPersistence.append("pending/sym-1.jsonl", "from-real\n")
    const e1 = await waitViaSymlink
    assert.equal(e1?.value, "from-real\n")
    assert.ok(e1?.version.endsWith(w1.version.slice(w1.version.indexOf(":"))))

    // 2. Wait on real path for next version, append via symlink path -> wakes immediately!
    const currentReal = await realPersistence.read("pending/sym-1.jsonl")
    assert.ok(currentReal)
    const ac2 = new AbortController()
    const waitViaReal = realPersistence.waitAndRead("pending/sym-1.jsonl", currentReal.version, ac2.signal)
    await new Promise(r => setTimeout(r, 20))
    await symlinkPersistence.append("pending/sym-1.jsonl", "from-symlink\n")
    const e2 = await waitViaReal
    assert.equal(e2?.value, "from-real\nfrom-symlink\n")
})

test("pending store recovers via watchdog when waitAndRead drops notifications or ignores AbortSignal", async () => {
    const base = createMemoryPersistence()
    const dropNotificationsPersistence = {
        read: (key: string) => base.read(key),
        // Simulate worst-case remote backend fault: commit succeeds, notification is lost,
        // and the hung stream does not even resolve on AbortSignal.
        waitAndRead: () => new Promise<undefined>(() => {}),
        write: (key: string, value: string, options?: Parameters<typeof base.write>[2]) => base.write(key, value, options),
        append: (key: string, chunk: string, options?: Parameters<typeof base.append>[2]) => base.append(key, chunk, options),
    }

    const store = createSessionStoreFromPersistence(dropNotificationsPersistence, {recheckIntervalMs: 40})
    const owner = {generation: "gen-1", fencingToken: 1}

    await store.enqueueForNewOwner(sampleSubmission("s-watchdog", "initial"), owner)
    assert.equal((await store.recallForOwner("s-watchdog", owner)).length, 1)

    // Start waiting while queue has only header; waitAndRead hangs silently.
    const waitController = new AbortController()
    const waiting = store.waitAndRecallForOwner("s-watchdog", waitController.signal, owner)
    await new Promise(r => setTimeout(r, 15))

    // Commit a new message whose push notification is completely lost.
    await store.enqueueForActiveOwner(sampleSubmission("s-watchdog", "recovered-after-lost-notify"), owner)

    // Watchdog cancels the hung waitAndRead and recovers the message via authoritative read()!
    const recovered = await waiting
    assert.equal(recovered.length, 1)
    assert.equal(
        "operation" in recovered[0]! && recovered[0].operation.kind === "user-input"
            ? recovered[0].operation.prompt
            : "",
        "recovered-after-lost-notify",
    )

    // Caller aborting signal also unblocks immediately even when waitAndRead ignores AbortSignal.
    const abortController = new AbortController()
    const hungWait = store.waitAndRecallForOwner("s-watchdog", abortController.signal, owner)
    await new Promise(r => setTimeout(r, 10))
    abortController.abort()
    assert.deepEqual(await hungWait, [])
})
