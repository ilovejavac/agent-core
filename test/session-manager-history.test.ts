import assert from "node:assert/strict"
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join} from "node:path"
import test from "node:test"
import {
    AgentSdk,
    createManagerBuilder,
    type AgentEvent,
    type AgentEventDelivery,
    type SessionManager as PublicSessionManager,
} from "../src/index.ts"
import {AbstractAgent} from "../src/agent/core.ts"
import {
    createAgentLifeFromPersistence,
    createMemoryPersistence,
    createSessionStoreFromPersistence,
    historyStorageKey,
} from "../src/agent/store/index.ts"
import {SessionManager} from "../src/session-manager.ts"
import {submission} from "./helpers/session-fixtures.ts"

test("loadHistory returns stored non-delta events without context.compaction.result while keeping snapshots in storage", {timeout: 3_000}, async () => {
    const persistence = createMemoryPersistence()
    const store = createSessionStoreFromPersistence(persistence)
    const life = createAgentLifeFromPersistence(persistence)

    const envelope = {sessionId: "history-session", runId: "run-1", timestamp: 100}
    const events: AgentEvent[] = [
        {type: "run.started", ...envelope, seq: 1, id: "e1", payload: null},
        {
            type: "message.delta", ...envelope, seq: 2, id: "e2",
            payload: {messageId: "m1", partIndex: 0, kind: "text", delta: "hello"},
        },
        {
            type: "message.ended", ...envelope, seq: 3, id: "e3",
            payload: {messageId: "m1", role: "assistant", content: [{partIndex: 0, kind: "text", text: "hello"}]},
        },
        {
            type: "context.compaction.ended", ...envelope, seq: 4, id: "e4",
            payload: {compactionId: "c1", trigger: "automatic", status: "succeeded"},
        },
        {
            type: "context.compaction.result", ...envelope, seq: 5, id: "e5",
            payload: {
                compactionId: "c1",
                trigger: "automatic",
                sdk: AgentSdk.OhMyPi,
                summary: "summary",
                entries: [{type: "compaction", id: "x"}],
            },
        },
        {type: "run.ended", ...envelope, seq: 6, id: "e6", payload: {status: "succeeded"}},
    ]

    class TestAgent extends AbstractAgent {
        private listener?: (event: AgentEvent) => void
        constructor(id: string) { super(id) }
        protected override async sendUserInput() {}
        protected override async handleControlInput() {}
        override subscribe(listener: (event: AgentEvent) => void) {
            this.listener = listener
            return () => { this.listener = undefined }
        }
        override async handleInput() {
            for (const event of events) this.listener?.(event)
        }
        override async waitForEnd() {}
        protected override async doDispose() {}
    }

    const manager: PublicSessionManager = new SessionManager(store, life, async id => new TestAgent(id))
    assert.deepEqual(await manager.loadHistory("history-session"), [])

    await manager.submit({...submission({kind: "user-resume"}), session: "history-session"})
    await manager.close("history-session")

    const delivery: AgentEventDelivery[] = await manager.loadHistory("history-session")
    const asAgentEvents: AgentEvent[] = delivery
    assert.equal(asAgentEvents.length, 4)
    assert.deepEqual(
        delivery.map(event => event.type),
        ["run.started", "message.ended", "context.compaction.ended", "run.ended"],
    )

    // Raw store still preserves context.compaction.result for SDK restoration.
    const raw = await store.load_history_from_store("history-session")
    assert.deepEqual(
        raw.map(event => event.type),
        ["run.started", "message.ended", "context.compaction.ended", "context.compaction.result", "run.ended"],
    )
})

test("loadHistory strips legacy payload.entries from context.compaction.ended without mutating source events", async () => {
    const legacyEnded = {
        type: "context.compaction.ended",
        id: "legacy-1",
        sessionId: "legacy-session",
        seq: 1,
        timestamp: 200,
        payload: {
            compactionId: "c1",
            trigger: "manual",
            status: "succeeded",
            tokensBefore: 500,
            entries: [{type: "compaction", id: "entry-1"}],
        },
    } as unknown as AgentEvent

    const compactionResult: AgentEvent = {
        type: "context.compaction.result",
        id: "result-1",
        sessionId: "legacy-session",
        seq: 2,
        timestamp: 201,
        payload: {
            compactionId: "c2",
            trigger: "automatic",
            sdk: AgentSdk.OhMyPi,
            entries: [{type: "compaction", id: "entry-2"}],
        },
    }

    const storedEvents: AgentEvent[] = [legacyEnded, compactionResult]
    const baseStore = createSessionStoreFromPersistence(createMemoryPersistence())
    const store = {
        ...baseStore,
        async load_history_from_store() { return storedEvents },
    }
    const manager = new SessionManager(
        store,
        {async alive() { return false }, async report() {}},
        async () => { throw new Error("unexpected agent creation") },
    )

    const loaded = await manager.loadHistory("legacy-session")
    assert.equal(loaded.length, 1)
    assert.equal(loaded[0]?.type, "context.compaction.ended")
    assert.equal("entries" in loaded[0].payload, false)
    assert.deepEqual(loaded[0].payload, {
        compactionId: "c1",
        trigger: "manual",
        status: "succeeded",
        tokensBefore: 500,
    })

    // Underlying in-memory object must remain untouched.
    assert.ok(legacyEnded.payload !== null && "entries" in legacyEnded.payload)
})

test("loadHistory works through createManagerBuilder with file persistence and rejects reserved IDs", async t => {
    const dir = await mkdtemp(join(tmpdir(), "agent-core-load-history-"))
    t.after(async () => { await rm(dir, {recursive: true, force: true}) })

    const sessionId = "Frontend/Session-1"
    const keptEvent: AgentEvent = {
        type: "message.ended",
        id: "m1",
        sessionId,
        runId: "r1",
        seq: 1,
        timestamp: 10,
        payload: {messageId: "u1", role: "user", content: [{partIndex: 0, kind: "text", text: "hi"}]},
    }
    const hiddenEvent: AgentEvent = {
        type: "context.compaction.result",
        id: "c1",
        sessionId,
        seq: 2,
        timestamp: 11,
        payload: {compactionId: "cmp-1", trigger: "automatic", sdk: AgentSdk.OhMyPi, entries: []},
    }
    const historyFile = join(dir, historyStorageKey(sessionId))
    await mkdir(join(dir, "sessions"), {recursive: true})
    await writeFile(
        historyFile,
        `${JSON.stringify(keptEvent)}\n${JSON.stringify(hiddenEvent)}\n{"type":"truncated"`,
        "utf8",
    )

    const manager: PublicSessionManager = createManagerBuilder(dir).build()
    assert.deepEqual(await manager.loadHistory(sessionId), [keptEvent])
    assert.deepEqual(await manager.loadHistory("non-existent-session"), [])

    await assert.rejects(
        () => manager.loadHistory("@agent-core/close/abc"),
        /Reserved session id/,
    )
})
