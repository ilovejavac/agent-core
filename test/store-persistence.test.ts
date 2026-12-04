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
    const filename = join(directory, "rollout-session.jsonl")
    const events = [1, 2, 3].map(seq => sampleEvent("session", seq))

    assert.deepEqual(await store.load_history_from_store("missing"), [])
    await writeFile(filename, `${JSON.stringify(events[0])}\n{"incomplete":`)
    assert.deepEqual(await store.load_history_from_store("session"), events.slice(0, 1))

    await Promise.all(events.slice(1).map(event => store.append_history_to_store("session", event)))

    assert.deepEqual(await store.load_history_from_store("session"), events)
    assert.equal(await readFile(filename, "utf8"), events.map(event => `${JSON.stringify(event)}\n`).join(""))
})

test("session storage key encoding is safe, injective, and case-collision-free", () => {
    assert.equal(encodeSessionStorageKey("session"), "session")
    assert.equal(historyStorageKey("session"), "rollout-session.jsonl")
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
}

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
