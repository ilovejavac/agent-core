# Persistence and Session Lock Adapter Contract

This document defines the storage and synchronization contract required by `SessionManager` and `ManagerBuilder` so the local Node.js/Bun file adapter and future distributed adapters (such as Redis or MySQL) provide identical correctness guarantees.

## Architecture Overview

Business queue and history semantics live inside `@centlu/agent-core` (`src/agent/store/` and `src/session-manager.ts`), **not** inside storage adapters:

- **`Persistence`** is a generic, durable UTF-8 key-value/append storage primitive supporting `read`, atomic `write` with optional version-based compare-and-swap (CAS), atomic `append`, and monotonic fencing enforcement.
- **`SessionLock`** provides per-session mutual exclusion, lock-wait timeouts, and strictly monotonically increasing fencing tokens.
- **`ManagerBuilder`** exposes a minimal chainable API (`.persistence(...)`, `.lock(...)`, `.lockTimeout(...)`, `.skill(...)`, `.build()`) and composes internal history, pending queue, and active-session liveness (`AgentLife`) directly from `Persistence`:
  - one combined `Persistence` implementation (`.persistence(adapter)`),
  - separate persistence implementations (`.persistence({ history?, pending?, life? })`), or
  - local defaults: file-backed persistence (`createFilePersistence(dir)`) for history & pending when `dir` is provided (or in-memory when omitted), plus in-memory persistence for liveness and an in-process per-session mutex for locking.

### Lifecycle & Delivery Semantics

- `SessionManager.submit()` acquires `SessionLock` **before** enqueuing or deciding whether to start an owner.
- Returning cleanly from `submit()` means **durable enqueue only**; it does not wait for agent startup or an agent reply. Startup or processing failure may lose an accepted message without automatic replay.
- If lock acquisition times out (default `5_000` ms, configurable via `.lockTimeout(ms)`) or durable write/append fails, `submit()` throws `SubmissionError` (`submitted: false`) and must never enqueue later in the background.
- On idle shutdown, the owner acquires the same `SessionLock` before performing its final pending recall:
  - If pending user submissions exist for the active generation, the owner releases the lock, stays active, and continues the run/recreate cycle.
  - If the queue is empty (or the session is closing), the owner holds the lock continuously through draining, agent disposal, final history flush, fencing update, and owner release (`AgentLife.release`).
- Pending records carry a non-secret owner `generation`. When a new owner takes over after a prior generation is no longer alive (e.g., crash, restart, or startup failure), stale-generation records are ignored/removed so old messages cannot unexpectedly execute after a later submission.
- `SessionManager` strips `TurnCredentials` before writing any submission to persistence. Adapters must never persist credentials or alter credential handling.

---

## Storage Keys and Encoding

The internal stores map session identifiers to logical keys using `encodeSessionStorageKey(sessionId)`:

| Purpose | Logical Key Pattern |
| --- | --- |
| History stream | `sessions/rollout-<encoded-session-id>.jsonl` |
| Pending queue | `pending/<encoded-session-id>.jsonl` |
| Remote close reply queue | `pending/<encoded-reply-channel>.jsonl` (from `@agent-core/close/<uuid>`) |
| Active session liveness (`AgentLife`) | `life/active.json` |
| Session fence scope (`fenceKey`) | `session/<encoded-session-id>` |

Encoding guarantees:
- Lowercase ASCII `[a-z0-9_-]` are preserved verbatim (for example `"session"` maps to `sessions/rollout-session.jsonl` and `pending/session.jsonl`).
- Uppercase ASCII, `/`, `\`, `.`, `%`, `~`, control characters, and non-ASCII UTF-8 bytes are percent-encoded (`%XX`), preventing path traversal and case-insensitive filesystem collisions (macOS/Windows).
- Empty IDs encode to `"%"` (distinct from literal `"%"` which encodes to `"%25"`).
- Encoded keys exceeding 160 characters are truncated to 80 characters plus `~<sha256-hex>`, keeping `sessions/rollout-<encoded>.jsonl` and `pending/<encoded>.jsonl` safely within `NAME_MAX` (255 bytes) while remaining collision-free.

Adapters must treat logical keys as opaque, case-sensitive UTF-8 strings and must reject invalid path traversal keys if mapping to a filesystem.

---

## `Persistence` Interface Contract

Defined in `src/agent/store/types.ts`:

```ts
export interface Persistence {
    read(key: string): Promise<PersistenceEntry | undefined>
    waitAndRead(
        key: string,
        afterVersion: PersistenceVersion | null,
        signal: AbortSignal,
    ): Promise<PersistenceEntry | undefined>
    write(key: string, value: string, options?: PersistenceWriteOptions): Promise<PersistenceWriteResult>
    append(key: string, chunk: string, options?: PersistenceAppendOptions): Promise<PersistenceWriteResult>
    fence?(key: string, fencingToken: number, options?: {fenceKey?: string}): Promise<void>
}
```

### 1. Durability

- A resolved `write()` or `append()` promise **MUST** guarantee the new data is durable according to the backend's durability target:
  - **Local filesystem**: file contents synced (`fsync`) before atomic `rename` (for `write`) or before returning (for `append`), with best-effort parent directory sync on rename.
  - **MySQL**: committed transaction on a durable storage engine (InnoDB with durable redo/binlog policy).
  - **Redis**: configured with appropriate persistence (`appendonly yes`, `appendfsync everysec`/`always`, or `WAIT` for replicated quorum) matching deployment durability requirements.
- If a write or append rejects, callers assume the mutation was not durably accepted. Adapters must avoid leaving partially visible writes on error.

### 2. Read Consistency (`read`) and Event-Driven Blocking Read (`waitAndRead`)

- `read(key)` is always **non-blocking**:
  - Returns `undefined` immediately when `key` does not exist.
  - When `key` exists (including an empty string `""`), returns `{ value, version, fencingToken? }`.
  - Must provide read-your-writes consistency (linearizable reads) with respect to completed `write` and `append` operations across all Pods.
  - Must never expose torn/half-written values from an in-progress `write`.
- `waitAndRead(key, afterVersion, signal)` is an **event-driven blocking read** (zero client-side polling in `agent-core`):
  - `afterVersion: null` indicates the caller last observed `key` as absent (`undefined`); a string `afterVersion` indicates the caller last processed that exact version.
  - If `(currentEntry ? currentEntry.version : null) !== afterVersion`, returns `currentEntry` immediately.
  - Otherwise, suspends without polling until a committed `write` or non-empty `append` changes `key`'s version (returning the updated `PersistenceEntry`), or until `signal` aborts (returning `undefined`).
  - Implementations **MUST NOT** return an entry whose version still equals `afterVersion` unless `signal.aborted` is `true` (`pending-store` enforces this fail-fast to prevent accidental tight loops).
  - **Defense in depth against lost wakeups**:
    - Distributed adapters (gRPC / Redis) **MUST** subscribe to the notification channel *before* checking the authoritative snapshot `(entry?.version ?? null) !== afterVersion`, re-verify the snapshot upon Pub/Sub reconnect, and optionally cap single-RPC wait times via `max_wait_ms` below L7 gateway idle limits.
    - As a last-resort safety net, `pending-store` also attaches an `.unref()` watchdog timer (default `5_000` ms) and `AbortSignal` guard around each `waitAndRead` call: if a remote backend ever commits a write whose wake notification is completely lost (or if a custom adapter hangs ignoring `AbortSignal`), the stale wait is cancelled and `pending-store` performs a fresh `read(key)` snapshot check so messages can never stall indefinitely.
  - For gRPC backends, `read` maps to a fast unary `Read` RPC with standard short deadlines, while `waitAndRead` maps to `WaitAndRead` (see `docs/persistence.proto`).

### 3. Atomic Write and Version-Based CAS (`write`)

- `write(key, value, options)` atomically replaces the entire value stored at `key`.
- `options.expectedVersion`:
  - `undefined`: unconditional write (still enforces `fencingToken` if provided).
  - `null`: **create-only CAS** — succeeds only if `key` does not currently exist; otherwise throws `PersistenceConflictError`.
  - `string`: **update CAS** — succeeds only if `key` currently exists and its current version equals `expectedVersion`; otherwise throws `PersistenceConflictError`.
- **Version monotonicity & ABA prevention**:
  - Every successful `write()` and every successful non-empty `append()` **MUST** produce a strictly new `version` string that differs from the previous version, even if the new value equals an earlier value (no ABA reuse).
  - Returning `{ version }` from `write()` or `append()` must match the `version` observed by an immediate `read(key)` if no intervening mutation occurred.

### 4. Append Atomicity (`append`)

- `append(key, chunk, options)` atomically appends `chunk` to the end of `key`, creating `key` with value `chunk` if absent.
- Concurrent `append()` calls on the same key **MUST NOT** interleave bytes inside a single `chunk` or lose any appended chunk.
- Every successful non-empty `append()` **MUST** advance `key`'s `version` so any concurrent `write(..., { expectedVersion })` using a pre-append version fails with `PersistenceConflictError`.
- Empty chunk (`chunk === ""`): must still validate and advance `fencingToken` (when supplied) and must not corrupt existing data.

### 5. Monotonic Fencing Enforcement

- `write`, `append`, and optional `fence` accept `fencingToken?: number` (a positive safe integer issued by `SessionLock`) and `fenceKey?: string` (defaulting to `key`).
- **Rule**: Let `H` be the highest fencing token previously accepted for `fenceScope = options.fenceKey ?? key` (or `0` if none):
  1. If `fencingToken < H`, the operation **MUST** reject with `StaleFencingTokenError` and **MUST NOT** modify the stored value, version, or high-water token.
  2. If `fencingToken >= H` and the operation succeeds (including passing any CAS check), the adapter **MUST** durably set `H = Math.max(H, fencingToken)` atomically with the mutation.
- **Separate history and pending persistence adapters**:
  - `SessionManager` calls `fenceSession(id, token)` on takeover and shutdown, which invokes `fence()` (falling back to zero-length `append()`) on **both** the pending persistence and the history persistence.
  - Implementing `fence()` avoids creating empty history keys before the first event is written while immediately blocking stale owners from appending late history events.
- **Durability alignment**:
  - In distributed deployments, the persisted fencing high-water mark and `SessionLock`'s token sequence **MUST** share the same durability scope. If the lock service resets its counter to `1` while persistence retains `H = 42`, new owners will fail with `StaleFencingTokenError`.

---

## `SessionLock` Interface Contract

Defined in `src/agent/store/types.ts`:

```ts
export interface SessionLock {
    acquire(sessionId: string, options?: SessionLockAcquireOptions): Promise<SessionLockLease>
}

export interface SessionLockLease {
    readonly sessionId: string
    readonly fencingToken: number
    release(): Promise<void>
}
```

### 1. Per-Session Mutual Exclusion

- At most one active lease may be granted for a given `sessionId` at any time (subject to distributed lease TTL expiry).
- Locks for distinct `sessionId` values **MUST** be independent and must not block each other.

### 2. Strictly Monotonic Fencing Tokens

- Every successful `acquire(sessionId)` **MUST** return a positive safe integer `fencingToken` strictly greater than every fencing token previously issued for that `sessionId` (including across lock-server failovers and Pod restarts in distributed deployments).

### 3. Timeout and Cancellation Semantics

- `options.timeoutMs`: maximum time in milliseconds to wait for acquisition.
  - When `timeoutMs === 0`: acquire immediately if unlocked; otherwise reject immediately with `SessionLockTimeoutError`.
  - When `timeoutMs > 0`: if not acquired within `timeoutMs`, reject with `SessionLockTimeoutError`.
  - When `timeoutMs` is omitted (used by owner shutdown): wait until acquired (or until `options.signal` aborts).
- **No ghost grants**: Once `acquire()` rejects due to timeout or `AbortSignal`, the adapter **MUST** cancel/remove the pending acquisition and **MUST NOT** later acquire the lock on behalf of the timed-out caller. If an underlying network RPC completes after local timeout, the adapter must immediately release that orphaned lease.

### 4. Idempotent Release and Lease TTLs

- `lease.release()` **MUST** be idempotent: calling it multiple times is a safe no-op and must never release a lease subsequently acquired by another holder (distributed adapters must compare-and-delete by lease owner token).
- Distributed locks should attach a bounded TTL (to recover from crashed Pods) and either renew the lease while held during long shutdown/disposal operations or size the TTL safely above disposal + history flush latency. Even if a lease expires due to a long GC pause or network partition, fencing tokens in `Persistence` prevent the stalled holder from mutating queue or history state.

---

## Deployment Profiles & Adapter Blueprints

### Local Default (Single-Process Node.js or Bun)

- **Scope**: One Node.js or Bun process owns a local data directory (`createManagerBuilder(dir)`).
- **Persistence**: `createFilePersistence(dir)` uses standard `node:fs/promises` APIs compatible with both Node.js and Bun.
  - `write`: writes to a fixed-length sibling temp file (`.tmp-<pid>-<uuid>` so long keys never hit `ENAMETOOLONG`), `fsync`, atomic `rename`, best-effort directory `fsync`.
  - `append`: stages appends into a fixed-length sibling temp file (copy-on-write via in-memory buffer for small files and `COPYFILE_FICLONE | COPYFILE_EXCL` for large files), calls `fsync`, and atomically `rename`s onto the target; an `fsync` failure never modifies the live file at any size.
  - Pending files live under `<dir>/pending/<encoded>.jsonl`; history files live under `<dir>/sessions/rollout-<encoded>.jsonl`.
  - `waitAndRead` wakes on committed writes from file persistence adapters in the same process using the same resolved path.
- **Lock**: `createMemorySessionLock()` provides an in-process FIFO per-session mutex with monotonic tokens, timeout, and abort cleanup.
- **Restart behavior**: Pending and history files survive process restarts on disk; because the previous process is gone on restart, in-process mutex tokens start cleanly while invalid prior-generation pending records are ignored/removed on the next owner takeover.

### Redis Adapter Blueprint (Multi-Pod)

Use a single Redis primary (or Redis Cluster with hash-tag keys `{session:<encoded>}` so data, version, and fence keys map to the same hash slot) and execute every `Persistence` mutation via **Lua scripts** for atomicity:

- **Key layout** (co-located via hash tag `{<fenceKey>}`):
  - Value & version hash: `{<fenceKey>}:kv:<key>` with fields `value`, `version` (integer counter).
  - Fence high-water key: `{<fenceKey>}:fence` storing integer `H`.
- **`read(key)`**: Lua script reading `HGETALL` on kv hash + `GET` on fence key so `value`, `version`, and `fencingToken` come from one atomic snapshot.
- **`waitAndRead(key, afterVersion, signal)`**: Subscribe to key notification channel, read snapshot (`read(key)`), and if `(entry?.version ?? null) !== afterVersion` return immediately; otherwise park on Pub/Sub wakeup (re-checking snapshot on Pub/Sub reconnect for self-healing) or resolve `undefined` on `signal` abort. `write` and non-empty `append` Lua scripts `PUBLISH` on commit.
- **`write(key, value, { expectedVersion, fencingToken, fenceKey })`**: Lua script that:
  1. Checks `fencingToken >= currentFence` (else returns stale error + currentFence).
  2. Checks `expectedVersion` against `HGET version` (`null` requires key absent; string requires exact match; else returns conflict error + actualVersion).
  3. Sets `value`, `HINCRBY version 1`, updates `fence = max(currentFence, fencingToken)`, returns new `version`.
- **`append(key, chunk, { fencingToken, fenceKey })`**: Lua script that:
  1. Checks `fencingToken >= currentFence`.
  2. If `chunk ~= ""`, appends `chunk` to `value` and `HINCRBY version 1` (using a Redis string key `{<fenceKey>}:val:<key>` with native `APPEND` + companion `{<fenceKey>}:ver:<key>` with `INCR` avoids copying large history values inside Lua!).
  3. Updates `fence = max(currentFence, fencingToken)`, returns new `version`.
- **`fence(key, fencingToken, { fenceKey })`**: Lua script checking `fencingToken >= currentFence` and updating `fence`.
- **`SessionLock` in Redis**:
  - Maintain a durable monotonic token counter key `agent_core:lock_seq:<session>` (or global `agent_core:lock_seq`) incremented with `INCR` **only when lock acquisition succeeds** inside the lock-acquire Lua script:
    ```lua
    -- KEYS[1] = lock key, KEYS[2] = token counter key
    -- ARGV[1] = holderId, ARGV[2] = ttlMs
    if redis.call("SET", KEYS[1], ARGV[1], "NX", "PX", ARGV[2]) then
        return redis.call("INCR", KEYS[2])
    end
    return 0
    ```
  - Renew periodically (`PEXPIRE` if `GET KEYS[1] == holderId`) while held; release via Lua compare-and-delete (`if GET == holderId then DEL`).
  - Waiters back off or subscribe to a release Pub/Sub channel until `deadline`, never exceeding `timeoutMs`, and release immediately if an acquisition reply arrives after timeout.
  - **Durability note**: Ensure the Redis instance storing lock counters and fences uses durable persistence (`AOF`) so a Redis restart cannot reset `lock_seq` below already-persisted fence values in MySQL/Redis.

### MySQL Adapter Blueprint (Multi-Pod)

Use InnoDB tables with row-level locking (`SELECT ... FOR UPDATE`):

```sql
CREATE TABLE agent_persistence (
    storage_key VARCHAR(255) NOT NULL PRIMARY KEY,
    fence_key   VARCHAR(255) NOT NULL,
    payload     LONGTEXT NOT NULL,
    version     BIGINT NOT NULL DEFAULT 1,
    updated_at  BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE agent_fences (
    fence_key     VARCHAR(255) NOT NULL PRIMARY KEY,
    fencing_token BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE agent_session_locks (
    session_key   VARCHAR(255) NOT NULL PRIMARY KEY,
    holder_id     VARCHAR(64) NULL,
    fencing_token BIGINT NOT NULL DEFAULT 0,
    expires_at_ms BIGINT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

- **`Persistence` transaction flow (`write` / `append` / `fence`)**:
  1. `BEGIN`.
  2. Lock fence row (`INSERT IGNORE INTO agent_fences (fence_key, fencing_token) VALUES (?, 0)` then `SELECT fencing_token FROM agent_fences WHERE fence_key = ? FOR UPDATE`).
  3. If `fencingToken < row.fencing_token`: `ROLLBACK` and throw `StaleFencingTokenError`.
  4. For `write`: lock `agent_persistence` row (`SELECT version FROM agent_persistence WHERE storage_key = ? FOR UPDATE`), enforce `expectedVersion`, `INSERT` or `UPDATE SET payload = ?, version = version + 1`.
  5. For `append`: lock row `FOR UPDATE`; if absent `INSERT ... VALUES (?, ?, ?, 1)`, else `UPDATE SET payload = CONCAT(payload, ?), version = version + 1`. (For high-volume history streams, an append-only `agent_persistence_chunks (storage_key, seq BIGINT AUTO_INCREMENT, chunk MEDIUMTEXT)` table avoids rewriting large `LONGTEXT` blobs on each append while keeping `agent_persistence.version` updated in the same transaction.)
  6. If `fencingToken > row.fencing_token`: `UPDATE agent_fences SET fencing_token = ? WHERE fence_key = ?`.
  7. `COMMIT`.
- **`SessionLock` in MySQL**:
  - Inside a short transaction:
    1. `INSERT IGNORE INTO agent_session_locks (session_key, holder_id, fencing_token, expires_at_ms) VALUES (?, NULL, 0, 0)`.
    2. `SELECT holder_id, fencing_token, expires_at_ms FROM agent_session_locks WHERE session_key = ? FOR UPDATE`.
    3. If `holder_id IS NULL OR expires_at_ms <= nowMs`:
       `UPDATE agent_session_locks SET holder_id = ?, fencing_token = fencing_token + 1, expires_at_ms = ? WHERE session_key = ?`, `COMMIT`, return `newToken`.
    4. Else `ROLLBACK`, sleep briefly (respecting `timeoutMs` / `signal`), and retry until deadline.
  - Release: `UPDATE agent_session_locks SET holder_id = NULL, expires_at_ms = 0 WHERE session_key = ? AND holder_id = ?`.
  - Because `fencing_token` is stored durably in InnoDB and incremented in place, tokens remain strictly monotonic across Pod and database restarts.

---

## Adapter Conformance Test Suite

Every custom `Persistence` and `SessionLock` adapter **MUST** pass the following conformance tests before production rollout:

### `Persistence` Conformance Checklist

1. **Absent read**: `read(missingKey)` returns `undefined`.
2. **Create-only CAS (`expectedVersion: null`)**: succeeds when absent, fails with `PersistenceConflictError` once key exists (even when value is `""`).
3. **Update CAS (`expectedVersion: v`)**: succeeds when version matches, fails with `PersistenceConflictError` when stale or when key is absent; does not modify stored value on conflict.
4. **Version advancement & ABA safety**: writing `A -> B -> A` yields three distinct versions; `append()` advances version so pre-append CAS `write()` fails with `PersistenceConflictError`.
5. **Concurrent append atomicity**: `N` concurrent `append(key, line_i)` calls produce all `N` complete lines with zero torn/interleaved lines and zero lost appends.
6. **Read-your-writes & durability**: data written or appended by client A is immediately visible to client B and survives client reconnect / process restart.
7. **Fencing enforcement**:
   - After accepting `fencingToken = 2` on `fenceKey` (via `write`, `append`, or `fence`), any `write`, `append`, or `fence` with `fencingToken = 1` on the same `fenceKey` rejects with `StaleFencingTokenError` and leaves stored value and version unchanged.
   - Equal token (`fencingToken = 2`) continues to succeed.
   - Higher token (`fencingToken = 3`) succeeds and advances the high-water mark to `3`.
8. **Empty-chunk append**: `append(key, "", { fencingToken })` enforces and advances fencing without corrupting existing content.
9. **Special keys**: keys produced by `historyStorageKey` and `pendingStorageKey` for special session IDs (`"../escape"`, `"@agent-core/close/uuid"`, uppercase/lowercase variants, 250-char IDs) round-trip independently without collision.
10. **Event-driven `waitAndRead`**: returns immediately when `afterVersion` is stale, suspends without polling when `afterVersion` matches current state (`null` when absent or current `version` string when present), wakes immediately with the new entry upon `write` or non-empty `append`, and returns `undefined` cleanly on `AbortSignal` cancellation.

### `SessionLock` Conformance Checklist

1. **Per-session mutual exclusion**: a second `acquire(s)` blocks until the first lease releases; concurrent holders never overlap in a critical section.
2. **Cross-session independence**: holding `acquire("s1")` does not block `acquire("s2")`.
3. **Strictly monotonic fencing tokens**: `t1 < t2 < t3` across sequential acquisitions on the same session, including across adapter reconnects / lock-server restarts.
4. **Zero-timeout behavior**: `acquire(s, { timeoutMs: 0 })` succeeds immediately when free and rejects immediately with `SessionLockTimeoutError` when held.
5. **Timeout & abort non-grant**: a caller that rejects with `SessionLockTimeoutError` (via `timeoutMs` or `AbortSignal`) never receives a lease after the current holder releases, and never blocks subsequent waiters.
6. **Idempotent & owner-scoped release**: calling `lease1.release()` twice after `lease2` has been acquired does **not** release `lease2`.

### End-to-End `SessionManager` Race Suite

Wire the adapter pair (`Persistence` + `SessionLock` + shared `AgentLife`) into `SessionManager` (as demonstrated in `test/session-manager-*.test.ts`) and verify:

1. **Submit before final recall**: submission arriving before the shutdown lock is acquired is observed by the existing owner without releasing ownership.
2. **Submit blocked behind empty final recall & disposal**: submission arriving after the owner obtains the shutdown lock cannot append until draining, disposal, history flush, and `AgentLife.release` have all completed.
3. **Concurrent successor submissions**: multiple concurrent submissions across Pods waiting behind shutdown create at most one successor owner/agent.
4. **Startup failure**: `submit()` still returns success after durable enqueue; startup failure surfaces through failure reporting; later generation does not replay the failed generation's message.
5. **Lock timeout & append failure**: returns `SubmissionError` (`submitted: false`), leaves no pending record, and never enqueues later in the background.
6. **Stale-generation cleanup**: pending records survive restart without credentials, and prior-generation records are ignored/removed on takeover.
7. **Stale fencing token protection**: a stalled prior owner with an older fencing token cannot modify shared pending queue or history state after a newer owner takes over (tested for both combined and separate history/pending persistence instances).
