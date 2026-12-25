# durability

## 5.7.2

### Patch Changes

- 2d67a30: Let bundlers drop unused Durable Object implementations when importing `every`, size limits, or just the events, errors or migrations from `durability/socket` and `durability/experimental/xstate`.
- 8bfd5d7: Use explicit TypeScript paths for local imports and rewrite them to JavaScript when building the published packages. Tenet now runs its embedded configuration loader as TypeScript. Public package imports are unchanged.
- Updated dependencies [8bfd5d7]
  - @durability/transforms@0.7.4

## 5.7.1

### Patch Changes

- e637feb: Reduce SQLite work during fanout delivery and on Durable Object wake. No application code changes are required.
  - `DurabilityFanout` skips targets with no deliveries due while still waiting for in-flight deliveries. It schedules retries for a failed batch in one transaction without overwriting newer claims.
  - `migrate()` checks current schemas without opening a write transaction, including for custom primitives registered with `DurabilityScheduler.define()`.
  - `Durability` returns newly inserted operations without reading them back from SQLite.

  The reversible `durability_0039_fanout_fresh_index` migration separates first attempts from due-time lookups to reduce index writes on retries. If you plan to roll back, check whether the target release still limits automatic downgrades to two unknown migrations per primitive.

- 03c4f24: Add experimental `workflowEvents()` for streaming selected Cloudflare Workflow events over SSE. Define public messages once, serve them with `.stream()`, and use `.subscribe()` with inferred browser handlers. The Vite plugin keeps the projection and its imports in the Worker build.

  **Nothing breaks:** the entry points are new.

- 9a7df18: Allow built-in primitives to roll back any number of migrations using their stored `down` scripts. Application migrations and custom primitives still reject more than two unknown migrations. Older releases retain their original limit when used as rollback targets.

## 5.7.0

### Minor Changes

- bb9a487: Add `DurabilityScheduler.define()` to create reusable SQLite-backed primitives. Construct a definition with `new Sessions({ scheduler, channel: 'users' })`. Queries, mutations and constructor overrides are inferred from the definition. Optional scheduled work shares the object's alarm and concurrency limit; synchronous mutations and scheduled runs commit their writes and alarm updates together.

### Patch Changes

- b0e31e4: Prevent late Fanout callbacks from automatically acknowledging timed-out messages while a sibling is being dead-lettered. Preserve each storage write's own error on retry and dead-letter handoff, even when another write hangs.
- d473ec0: Preserve operation and named alarm timeouts even when an abort listener resolves the handler. Reject memo reads from superseded attempts, including saved keys, while allowing retries to reuse earlier results. Keep a replacement operation tracked by live timers when a purged handler finishes late.
- 498e28d: Cancelling a pending named alarm no longer aborts a still-running handler from an earlier occurrence of the same name. `cancel()` still returns whether it deleted a pending occurrence.

  `every()` now rounds positive periods up to whole milliseconds before adding them to the clock. If the next deadline is invalid, settlement reports `durability.alarm.recurrence_failed` and stops recurrence without retrying a successful handler. An explicit `raiseActivity()` rejects instead of storing an invalid deadline.

- 8c1036d: Normalize omitted optional configuration fields, callbacks, and internal helper arguments to explicit `null` after option resolution without changing public option types or runtime behavior.
- 161eb28: Use explicit `null` for missing internal values across private fields and internal helpers while keeping public types, option defaults, and runtime contracts unchanged.
- f53ef19: Fix queue-mode Outbox retries so fractional `RetryAfterError` delays no longer block the queue, and respect the retry floor even when the delay policy fails, up to the existing timer limit. Editing the entry passed to `deliver` no longer changes the attempt used for settlement.

  Keep the first queued value and its position when a getter stages the same key during serialization.

- 881e4db: Prevent stale callbacks from reaching a replacement actor’s state in `DurabilityMachine`, and prevent a timer already listed for delivery from firing on a newly started instance under a reused key.
- 0e166b0: Keep DurabilityLog redeliveries complete and fenced across slow cold reads, concurrent flushes and discards. Failed reads no longer spend processing attempts. Discarded offsets stay discarded even when a write finishes late, and leased consumers can continue across gaps without losing the retained records.

  Reject unsafe cursor offsets and malformed Unicode identifiers before SQLite can store ambiguous keys or unreadable positions.

- 0f3cdc7: Prevent `DurabilitySchedule.reschedule()` from replaying ticks after a jitter increase, reject unsafe jittered firing times, and start queued runs before new ticks after eviction. The automatic `durability_0038_schedule_start_after` migration records the search boundary for new versions. Downgrading drops that boundary.

  Wait for the recorded outcome to commit before delivery, isolate lifecycle event errors from delivered outcomes, and keep earlier outcome retries on the alarm while a timed-out run still holds its slot.

- 1ce48b0: Keep the physical alarm for committed work when a synchronous write overlaps alarm reconciliation or surrounding transactions roll back. Previously the scheduler could delete or delay the alarm, leaving work stranded after eviction.

  If setting an earlier in-memory timeout throws, the shared timer now tries to restore the previous deadline before returning the error.

- 347baef: Fix semaphore allocation after a live limit reduction. Existing grants and leases now count against the combined ceiling in both allocation passes and in `usage().available`. Work already admitted is not cancelled. A reported unknown lease also reduces grant capacity in the reporting round when leasing is enabled. Disabling leases now stops issuance without forgetting outstanding permits, and the holder still processes their retirement and release reports.
- 347baef: Keep semaphore requests within protocol limits by rotating demand and cumulative reports across paced rounds. Return unused lease capacity when delivery is too late for safe local draws. Reject fractional absolute provisioning and unsafe lease budgets before storing permit counts.
- Updated dependencies [8c1036d]
- Updated dependencies [161eb28]
  - @durability/transforms@0.7.3

## 5.6.2

### Patch Changes

- 665788f: Acknowledge a fanout storage target's successful writes in one transaction per batch instead of one per message, so archiving a batch commits once rather than once per message. Writes that finish before an attempt times out are still acknowledged after the timeout, under a deadline of their own.

  **Nothing breaks:** the storage target's contract and the delivery identity it receives are unchanged.

- 49bff85: Drop the `durability_alarms_channel_pending_idx` index with the `durability_0028_alarms_drop_channel_pending_index` migration. `durability_alarms_pending_idx` already serves every query for pending alarms, including one channel's due alarms, so the extra index only added a page to every write that schedules, retries or fails a named alarm. Reverting the migration recreates the index.

  **Nothing breaks:** the migration runs when the helper is constructed, as the others do. A rollback with `DurabilityAlarms.migrate(context, target)` to an earlier target also reverts it and lists it in `rolledBack`.

- adde252: Drop the `durability_calls_channel_pending_idx` index with the `durability_0027_calls_drop_channel_pending_index` migration. It duplicated `durability_calls_pending_idx`, which already finds a channel's due calls, so every registration, retry and settlement wrote one more index page than it needed. Reverting the migration recreates the index.

  **Nothing breaks:** the migration runs when the helper is constructed, as the others do. A rollback with `Durability.migrate(context, target)` to an earlier target also reverts it and lists it in `rolledBack`.

- f103165: Drop the `durability_log_records` index on append time with the `durability_0033_log_drop_appended_index` migration. No query used it, and maintaining it wrote an extra database page on every `DurabilityLog` append and trim. A downgrade recreates it.

  **Nothing breaks:** the migration runs when the log is constructed, as the others do. A rollback with `DurabilityLog.migrate(context, target)` to an earlier target also reverts it and lists it in `rolledBack`.

- dcc2714: Drop the outbox `created_at` index (`durability_outbox_created_idx`), which no query reads, with the `durability_0030_outbox_drop_created_index` migration. Every stage and acknowledgement rewrote its pages, so each now writes one page fewer; this also applies to the topology and semaphore queue outboxes. Rolling the migration back recreates it.

  **Nothing breaks:** the migration runs when the outbox is constructed, as the others do.

- e75b610: Add `DurabilityMachine` (experimental, `durability/experimental/xstate`), which runs an XState 6 machine durably in a Durable Object. Each event is one synchronous commit of the snapshot and its timers, which joins the caller's transaction. The machine's actions run inside that commit; `after`, state `timeout` and invoke `timeout` are durable timers; actors made with `createAsyncLogic` or `createCallbackLogic` run in memory while their state is active and start again after an eviction. Instances can be keyed, and a final state can destroy the object's storage once every outbox has delivered. Durable messages are staged in a `DurabilityOutbox` in queue mode from an action. The machine's tables are added by the `durability_0036_create_machines` migration.

  `xstate@6.0.0-beta.8` is an optional peer dependency, pinned to that version.

  **What you must do:** nothing unless you use `durability/experimental/xstate`. To use it, install `xstate@6.0.0-beta.8`, exactly that version, and write the machine in XState 6 syntax. A project that already depends on another XState version is told of an unmet peer dependency by its package manager, whether or not it imports `durability/experimental/xstate`, until it moves to that version.

- f3ea0fb: Write fewer pages per fanout delivery. The `durability_0031_fanout_drop_unused_indexes` migration drops `durability_fanout_deliveries_pending_idx` and `durability_fanout_deliveries_created_idx`, which no query reads but every delivery's insert and settlement updated (and each claim, for the pending one). The `durability_0032_fanout_deliveries_without_rowid` migration then stores deliveries in a `WITHOUT ROWID` table keyed by channel and delivery ID, copying existing deliveries, so an insert or settlement no longer also writes a separate primary-key index. Rolling either migration back restores the previous table and indexes with their rows.

  **Nothing breaks:** both migrations run when the fanout is constructed and keep pending deliveries. Only code that reads `durability_fanout_deliveries` directly can no longer use its `rowid`.

- 22559c4: Store memoized results in a `WITHOUT ROWID` table with the `durability_0029_memos_without_rowid` migration, so saving or deleting a result writes one b-tree instead of the table and its primary-key index. Memoized keys keep the order they were saved in, including results saved before the migration, and reverting the migration restores the previous table.

  **Nothing breaks:** the migration copies existing results and runs when `Durability` or `DurabilityAlarms` is constructed. Only code that reads `durability_memos` directly sees the new `saved_order` column and can no longer order by `rowid`.

- ba60f90: `DurabilityOutbox` (experimental, `durability/experimental`) delivers a channel in one of two modes, chosen with the new `mode` option. `mode: 'replace'`, the default, is the outbox as it was: a key holds its newest value, and due keys are published in batches with `publish`. `mode: 'queue'` delivers every staged entry with `deliver(entry)`, one at a time, first in, first out across the channel, never merged or replaced; each entry is retried with the library's retry options until it is delivered or dead-lettered, and a dead-lettered entry does not hold up the ones behind it.

  `stage(key, value)` and `stageSync(key, value)` are the same calls in both modes and return a number: the value's version in replace mode, the entry's position in its channel in queue mode. In queue mode the key is the entry's identity, which the receiver deduplicates on, and staging a key again while the channel still holds its entry writes nothing.

  In queue mode, `onDelivered(entry, reply)` and `onDeadLettered(entry, error)` run synchronously inside the commit that deletes the settled entry, so a write made there commits with the settlement or not at all. A handler that throws or returns a promise rolls the settlement back, and the entry is delivered again after 15 seconds. `DurabilityScheduler.destroy()` waits for a queue-mode delivery in flight as it does for a publication, and aborts its signal with `DurabilityDestroyedError` once it stops waiting.

  `DurabilityOutboxConfig` is a union on `mode`: an option of the other mode is a type error and a construction error, as are `retries.maxAttempts` in replace mode, which retries until acknowledged, and a `retries.delay` that is not a function. One channel belongs to one outbox, whichever its mode. Lifecycle events of outbox entries carry the `mode` of their channel.

  Entries in queue mode are one row each in the new `durability_outbox_queue` table, added by the `durability_0035_create_outbox_queue` outbox migration.

  **What breaks, and what to change:**
  - `retries.maxAttempts` on an outbox without `mode: 'queue'` now throws when the outbox is constructed; it was ignored. Remove it, or use queue mode.
  - A `retries.delay` that is not a function now throws when the outbox is constructed; it used to fall back to 60 seconds at every retry. Pass a function.
  - `DurabilityOutboxConfig` is now a union of the two modes' options. Types derived from it with `Omit` or `Pick` no longer tell the modes apart: narrow it to one mode first, for example with `Extract<DurabilityOutboxConfig<Value>, { mode: 'queue' }>`.
  - Lifecycle events of outbox entries have the new field `mode`. Code that builds such events itself, for example in tests, must set it.

- 5b19c11: Add `stageSync(key, value)` to `DurabilityOutbox`, which stages in a synchronous commit that joins the caller's: inside `ctx.storage.transactionSync()` or another helper's synchronous commit, the entry commits with the caller's writes or is rolled back with them, alarm change included. Publication starts from memory without waiting for the alarm, and the `registered` lifecycle event is emitted only once the entry is known to be stored.

  **Nothing breaks:** `stage()` is unchanged.

- bee4e9c: `DurabilityOutbox` writes fewer rows. Its table is now `WITHOUT ROWID`, keyed by channel and entry, with no secondary index, so a stage writes 2 rows instead of 6 (the entry and the version counter), and a claim, a retry or an acknowledgement writes 1 row instead of 3, 3 and 5. This also applies to the outbox channels of topology and the semaphore queue. The `durability_0034_outbox_without_rowid` migration copies the pending entries into the new table; its `down` restores the previous table with its due and pending indexes, but not the `created_at` index, which no query reads.

  **Nothing breaks:** the API is unchanged and the migration runs when the outbox is constructed. An earlier version of the library deployed again reverts it with its stored `down` script.

- 8c2a587: Enable resumable uploads on all R2 bindings in the entry Worker or select individual buckets by name. Configure `doTransforms({ bindings: [r2Uploads] })` with `r2Uploads` from `durability/r2/upload/vite`, then use `env.ARTIFACTS.uploads.get(uploadId)` without manually wiring an uploader namespace. The transforms integration generates independent SQLite coordinators per binding, preserves existing resources and migration history, and infers the extended binding types. Include `BindingTransform` descriptions and `extendBinding` for application-defined extensions, with a build-your-own example.

  Include the browser-safe `uploadFile` client from `durability/r2/upload/client`, shared transport types, configurable concurrency capped by the server, fresh-stream retries, resume progress, cancellation, and explicit completion. Persist part acknowledgements, reconcile uncertain R2 completion, and expire abandoned uploads without exposing bucket credentials or URLs.

- ddb3b07: A redelivered alarm run (`isRetry`) now arms the physical alarm `alarmMinDelayMs` ahead before it does anything else. The platform drops an alarm after a fixed number of redeliveries of the same alarm time, including runs that die without throwing, so pending work could be left with no alarm; a new alarm time starts a new budget.

  **Nothing breaks:** the helpers' API and the order work runs in are unchanged. A redelivered run makes one more alarm write.

- c15a0a4: Add `DurabilityScheduler.destroy()`, which deletes everything a Durable Object stores, with its alarm, once its work is over. No new attempt or outbox publication starts after the call, running attempts and a publication in flight are waited for up to `waitMs` (default 30 seconds), attempts still running are then aborted with `DurabilityDestroyedError`, and the storage and alarm are deleted in one turn. Afterwards every write through a helper on the scheduler throws `DurabilityDestroyedError`.

  **Nothing breaks:** the method and the error are new.

- b94c799: `DurabilitySocket` deletes events older than its retention window in batches, at most every 100 publishes, instead of deleting the oldest event on every publish. Once a channel holds more than `retention` events, each publish now writes fewer database pages. Replay still reads exactly the newest `retention` events.

  **What changes for you:** between two trims a channel's rows in `durability_socket_events` number up to `retention` + 99 (twice `retention` less one when `retention` is below 100). Only code that reads that table directly sees the extra rows; nothing in the API changes.

- e9d1e8a: The scheduler can now write a helper's rows and set the alarm for them in one synchronous commit that joins the caller's, without reading the alarm first. The alarm is set from the time the scheduler last read or wrote, so a commit that leaves it where it is writes no alarm, and it is never deleted while an alarm handler runs. A caller's transaction that rolls the alarm write back is found by a read after the synchronous work, which reconciles the alarm again.

  **Nothing breaks:** no helper uses it yet, and the public API is unchanged.

- Updated dependencies [8c2a587]
  - @durability/transforms@0.7.2

## 5.6.1

### Patch Changes

- e86c8a7: Fix five `DurabilityLog` bugs in cold flushing and leases:
  - A retried cold flush now carries exactly the records of the first attempt. `trim()` records the range before calling `cold.write` and clears it in the transaction that indexes the segment and deletes the records, so an adapter that keys segments by first offset and refuses to overwrite, as the README advises, can no longer make the log index a shorter segment as covering more records and delete the records it never stored. This adds the `durability_0026_create_log_pending_flushes` migration.
  - Overlapping `lease()` calls on one consumer, including calls that read flushed ranges from cold storage, no longer receive the same offsets or exceed `maxParallelism`.
  - `ack()` and `nack()` throw `LogLeaseError` when the named consumer does not hold the batch, instead of settling another consumer's range.
  - An `ack()` behind 100 or more settled ranges no longer exceeds the 100 bound parameters per query of SQLite-backed Durable Objects, which made it fail on every retry.
  - Acking a range that retention trimmed entirely now deletes its lease row instead of keeping it forever.

## 5.6.0

### Minor Changes

- 1b6de82: Add `RetryAfterError`, which a `Durability` operation handler or a named alarm handler can throw to ask for its next retry no sooner than `retryAfterMs` from the failure, for example to honour an HTTP `Retry-After`. The retry waits for the longer of the policy's `delay` and the hint, still counts against `maxAttempts`, and `NonRetryableError` and the last attempt remain terminal. The constructor throws `RangeError` for a negative or non-finite delay. Fanout and outbox already set explicit delays through `retry(delayMs)` and are unchanged.

### Patch Changes

- b1e601d: `DurabilityLog` now stores records whose serialized body is larger than one SQLite row, splitting payloads over 1 MiB into parts that are reassembled on read, so a large record is still one record with one offset. `read` and `lease` accept `maxBytes` to bound a page or leased range by payload bytes. Cold segments are capped at 64 MiB of payload, so a read from the cold tier or a flush loads at most that, or one larger record.
- ff07275: Add `every()` recurring named alarms. A handler wrapped in `every(periods, run, options?)` schedules its next occurrence after each run, from the period of the level the new `activity` option reports. `raiseActivity(level)` moves recurring alarms earlier after a state change.
- 3de9d87: Stop operations and named alarms from retrying before their retry delay. An alarm pass lists due rows before it has permits for them, so a row whose attempt failed and was rescheduled while the pass waited used to start its next attempt at once.
- Updated dependencies [4fb11d3]
- Updated dependencies [8849a8b]
- Updated dependencies [39d97fa]
  - @durability/transforms@0.7.1

## 5.5.1

### Patch Changes

- 879e280: Skip redundant physical alarm reconciliation in `registerChannel()` when an alarm is already active or the physical alarm is already aligned, and refresh only the in-memory early timer when a `DurabilitySchedule` hold loop exits instead of opening a duplicate storage transaction.

## 5.5.0

### Minor Changes

- 104988e: Add `DurabilityLog.discardBefore(offset, limit?)`, which deletes the records an object still holds below an offset without handing them to cold storage. Retention removes records by age and size, whoever has read them, so a log whose consumers had all moved on kept those records until it was full or they were old. A caller that tracks its consumers can now free them as soon as nobody needs them.

## 5.4.0

### Minor Changes

- 2c7f65e: Type the results of callbacks that the helpers await but ignore as `void | Promise<void>` instead of `unknown`. This covers `DurableAlarmHandler`, fanout `deliver`, outbox `publish`, schedule `run` and `onOutcome`, semaphore queue `admit`, topology `deliver`, and the topology publisher's `write` and `delete` (now `Promise<void>`). Runtime behaviour is unchanged: these results were always discarded, and the new types make that explicit.

  A callback that returns a value now fails to typecheck. Wrap its body in a block and await instead of returning, for example `admit: async (items) => { await Promise.all(items.map(start)); }` instead of `admit: (items) => Promise.all(items.map(start))`.

- 2c7f65e: Rename the socket's phantom type exports from `durability/client` to say what they carry. This is a breaking rename of type-level API with no runtime change: the symbol is still `Symbol('durability.socket')`.
  - `socketShape` → `socketMessageMaps`, the `unique symbol` key whose property type holds a socket's inbound and outbound message maps.
  - `SocketShape<Inbound, Outbound>` → `SocketMessageMaps<Inbound, Outbound>`.
  - `AnySocketShape` → `AnyDurabilitySocket`, the constraint for any `DurabilitySocket`.

  The old names are removed, not aliased; replace them in your imports and type annotations. `@durability/tanstack-db` now constrains `socketCollectionOptions` with `AnyDurabilitySocket`, so upgrade both packages together.

- 2c7f65e: Require a schema for every `DurabilitySocket` inbound handler. Bare function handlers, which received the raw `unknown` input, are removed: each handler is now `{ input, handle }`, and `handle` receives the schema's output, so its parameter no longer needs an annotation and a mismatched one does not compile. Client `rpc` methods take the schema's input type; methods whose input was `unknown` no longer accept an optional `unknown` argument.

  Wrap each bare handler in a schema. A method that takes no input uses a schema for `undefined`, and the client still calls it without arguments:

  ```ts
  inbound: {
    // Before: list: () => this.list(),
    list: { input: v.undefined(), handle: () => this.list() },
    // Before: whoami: (_input: unknown, call: SocketCall<Metadata>) => call.metadata.user,
    whoami: {
      input: v.undefined(),
      handle: (_input, call: SocketCall<Metadata>) => call.metadata.user,
    },
    // Before: echo: (input) => input,
    echo: { input: v.unknown(), handle: (input) => input },
  },
  ```

  Use `v.unknown()` only when a handler really accepts any value. A method with a `v.undefined()` schema now rejects calls that send an input with `SocketInputError`, where a bare handler ignored it. The wire protocol, error frames, and channels are unchanged.

- 2c7f65e: Require `metadata` on a `DurabilitySocket` whose handlers need it. `metadata` was always optional, so a handler annotated with `SocketCall<{ user: string }>` could receive `undefined` when the option was left out. It is now required whenever any handler's `SocketCall<…>` metadata excludes `undefined`, and stays optional when every handler admits `undefined` or declares no metadata. A handler whose metadata is a union such as `User | undefined` no longer collapses the socket's metadata type to `never`, so such a socket can now set `metadata`.

  Each WebSocket attachment now records whether its metadata was captured. A connection accepted before the socket had `metadata`, such as one still open from before the deploy that added it, is closed with code `1012` on its next frame, before any handler runs; the browser client reconnects with backoff and the new upgrade captures metadata. Its in-flight call rejects with `SocketConnectionLostError`. Attachments written by earlier versions stay readable and count as captured when they hold metadata.

  To migrate, add `metadata` to each socket that no longer compiles, or widen its handlers' annotations to admit `undefined`:

  ```ts
  new DurabilitySocket({
    context: this.ctx,
    inbound: {
      whoami: {
        input: v.undefined(),
        handle: (_input, call: SocketCall<{ user: string }>) =>
          call.metadata.user,
      },
    },
    outbound: {},
    metadata: (request) => ({
      user: request.headers.get('x-user') ?? 'anonymous',
    }),
  });
  ```

### Patch Changes

- 2c7f65e: Accept any WebSocket implementation in the socket client's `webSocket` option whose instances have `send`, `close` and `addEventListener`, the only members the client uses. Implementations that previously had to satisfy the full `WebSocket` interface still work.
- Updated dependencies [2c7f65e]
- Updated dependencies [2c7f65e]
  - @durability/transforms@0.7.0

## 5.3.0

### Minor Changes

- 3e2ae33: Start the retry of a timed-out operation or named alarm on schedule even when its handler has not stopped. A timed-out attempt used to keep its in-memory lock and concurrency permit until the handler settled, so a handler that never settled left the work pending forever, never reaching `maxAttempts`, and held one of the object's permits for good. A timeout now ends the attempt: the permit is returned and the next attempt starts at its retry time. A handler that ignores its abort signal can therefore run beside the retry; its result is discarded, and its `memoize` calls reject once the retry has started.
- 33f18fc: Stop a Durable Object from running into the runtime's limit of 10,000 pending `setTimeout` timers. Attempt, delivery, and publish timeouts and `DurabilityTracker` waits used to set one native timer each, so an object with enough of them open at once had `setTimeout` throw `QuotaExceededError`. They now sit in a min-heap ordered by due time behind a single native timer set for the earliest, so the number of native timers no longer grows with the number of open timeouts. Every other timer the helpers set inside a Durable Object goes through the same heap, and a `DurabilitySocketClient` connection keeps its call timeouts, reconnect backoff, and keep-alive ping behind one native timer of its own.

  Add `DurabilityScheduler.setTimeout(callback, delayMs)`, which schedules an in-memory timeout on that same heap and returns a function that cancels it, so application code in a Durable Object can hold any number of timeouts without reaching the limit.

### Patch Changes

- 661d392: Make `migrate()` and each helper's `migrate()` fully atomic. Reverting migrations recorded by a newer version used to commit on its own, so a later failure in the same call (for example a broken `up` script) left those migrations reverted; now the downgrade, the batch, and the history-table bookkeeping share one transaction, and a failed call leaves the schema and its history exactly as they were.
- 661d392: Keep the topology client's version fence across a missing read. After a read returned nothing, the client forgot the newest version it had seen, so a lagging replica could hand back an older snapshot from the same coordinator and readers resumed routing to members that had already left. The client now remembers the newest version separately from the cached view; an older snapshot that arrives with no view to keep serving is answered like the failed read before it, and the negative TTL is renewed.
- 192c7be: `DurabilitySchedule` gains an experimental `reschedule()` for a `nextOccurrence` whose answers change for a reason durability cannot see, such as which ticks the object owns. It asks `nextOccurrence` again from `now - jitterMs` and resolves `true` when the stored next tick changed, moving the alarm earlier or later in the same transaction, as a tick does. A stored tick that is already due is left to fire, ticks whose `dueAt` already passed are skipped rather than collapsed into a catch-up run, and no tick fires twice. The version, the stored jitter, cancels, runs, and outcome retries are unchanged, so `set()` and `cancel()` behave as before. `nextOccurrence` must still be synchronous, but no longer has to be deterministic.
- d2a80b7: Count a group's lease footprint against its `groupLimit` when the semaphore allocates grants. With `limitedGroups: 'withinGroupLimit'`, a group whose ceiling was filled by grants plus leased permits could still receive grants, in every provisioning mode, so more items ran than the group limit allowed. Retired leases stay charged to their group until their client confirms what it drew.
- Updated dependencies [661d392]
- Updated dependencies [661d392]
  - @durability/transforms@0.6.2

## 5.2.1

### Patch Changes

- da1cc4e: Validate internal rows, messages, and options with Valibot instead of zod. The `zod` dependency is replaced by `valibot`. What is accepted and rejected is unchanged; only the wording of validation errors differs, for example `Invalid JSON value` when a payload is not JSON. Socket handlers still take any Standard Schema validator as `input`.

## 5.2.0

### Minor Changes

- 310503e: `DurabilityAlarms` takes a `channel` option, so several instances share one scheduler: each channel holds one instance, alarm names are unique within a channel, and each instance runs, lists, and purges only its own alarms with its own policy and lifecycle hooks. A library can bring its own named alarms into an object that already has some, even with the same names. A migration changes the primary key to `(channel, name)`; existing alarms and memoized results stay on the default channel without changing their names. Due alarms of a channel no instance attached are kept and postponed until their channel's helper attaches again. Downgrading refuses to discard records on non-default channels; drain or explicitly purge them first.
- 48293d0: `Durability` takes a `channel` option, so several instances share one scheduler: each channel holds one instance, call IDs are unique within a channel, and each instance runs, lists, and purges only its own calls. A library can use a channel of its own without its calls meeting the application's. Due calls of a channel no instance attached are kept and postponed, with a `durability.channel_missing` report, until their channel's helper attaches again. A migration changes the primary key to `(channel, id)`; existing calls and memoized results stay on the default channel, with no restrictions on IDs. Downgrading refuses to discard non-default-channel records; drain or explicitly purge those channels first. `DurabilityOutbox` channels now share the same mechanism, and their unattached channels report `durability.channel_missing`.
- a519750: `DurabilityFanout` takes a `channel` option, so several instances share one scheduler: each channel holds one instance, and target IDs, message IDs, and deduplication keys are independent in each channel. Each instance delivers, acknowledges, retries, dead-letters, memoizes, and reports load only for its own channel, with its own targets, policies, DLQ, routing load, and lifecycle hooks. A library can attach its own fanout beside the application's, even with the same target names. A migration changes the primary keys to `(channel, key)` for message manifests and `(channel, id)` for deliveries; existing messages, deliveries, delivery IDs, and memoized results stay on the default channel unchanged. Due deliveries of a channel no instance attached are kept and postponed, with a `durability.channel_missing` report, until their channel's fanout attaches again; a removed target inside an attached channel is still retained and postponed by that channel's fanout. Downgrading refuses to discard records on non-default channels; drain them first.
- a519750: `DurabilityLog` takes a `channel` option, so several logs share one object without sharing records. Each channel holds one instance per scheduler and has its own offset counter, deduplication keys, consumer cursors, retention and byte budget, cold segment index, leases, and allocations; a trim, lease, ack, or nack on one channel never affects another, even with the same consumer names, keys, or batch ids. `LogSegment` passed to `LogColdStorage.write` now carries the log's `channel`; cold storage shared between channels must include it in the keys it writes, since channels flush overlapping offsets. Migrations change the log tables to composite `(channel, …)` keys; existing records, cursors, segment locators, pending leases, and allocations stay on the default channel unchanged. Downgrading refuses to discard data of non-default channels.
- 48293d0: A Durable Object now has one scheduler. Helpers configured with `context` and every `DurabilityScheduler` for the same object join it instead of each creating their own, which used to let one delete or move the physical alarm another had set and strand its work. Scheduler options merge across attachments; a different value for an option already set throws. Any helper's `alarm` runs the due work of every helper on the object, so a library can build helpers from the context it is given without asking for a scheduler. A second copy of durability reaching the same object throws.
- a519750: `DurabilitySchedule` takes a `channel` option, so several schedules share one scheduler: each channel holds one instance with its own schedule, versions, cancels, runs, outcomes, and lifecycle hooks, and two channels may tick at the same scheduled time. A channel whose runs hold the alarm invocation open no longer delays another channel's ticks, and interrupted-run recovery only touches the instance's own channel. Named channels' idempotency keys end with `:` and the JSON-encoded channel name, so they never equal default-channel keys, which are unchanged. The `durability_0018_schedule_channels` migration changes the primary keys to `(channel, id)` and `(channel, scheduled_time)` and moves an existing schedule and its runs to the default channel. The schedule and runs of a channel no instance attached are kept unchanged, without arming the alarm, until it attaches again. Downgrading refuses to discard named channels' schedules or runs.
- a519750: `DurabilitySemaphore` and `DurabilitySemaphoreQueue` take a `channel` option, so one object can hold several semaphore pools and several queues. Each pool has its own limit, groups, rounds, grants, and leases, reached through its own application RPC method. Each queue scopes its items, grants, keys, and leases, so queues may reuse item IDs and keys. Default queues keep version-1 messages; named queues use version 2 with `clientChannel`. The holder counts a client as `clientId` plus `clientChannel`, so queues sharing a `clientId` and a pool cannot claim, release, or settle each other's permits. It echoes the version and channel in its response. Old holders reject version 2 before allocating grants or leases, and named queues retain their work until a compatible holder responds; upgrade holders first. The default queue keeps its wire format and its `durability.semaphore-queue` outbox channel, and a named queue's outbox channel is a JSON tuple. Migrations move existing grants, leases, items, keys, and pending reports to the default channel without changing their IDs; records of a channel no instance attached are kept untouched; downgrading refuses to run while non-default records exist. Lease and `grant_reclaimed` lifecycle events gain optional `clientChannel` metadata.
- a519750: `DurabilitySocket` takes a `channel` option, so several sockets share one Durable Object: each channel holds one socket, and a library can bring its own even with the same method and event names. A connection belongs to the channel whose `fetch` accepted it; the channel is stored in its WebSocket attachment, so it survives hibernation, and any socket's `webSocketMessage` routes its frames to that channel's handlers. Outbound events reach only their channel's subscribers, and each channel numbers, retains, and replays its events independently. Connections accepted before this version belong to the default channel. A frame from a connection whose channel no socket attached closes it with code `1011` and a `durability.socket.channel_missing` report, and that channel's events are kept. A migration changes the event key to `(channel, seq)`; existing events stay on the default channel with their sequence numbers. Downgrading refuses to discard events on non-default channels. The wire protocol and browser client are unchanged.
- a519750: `DurabilityTopology` takes a `channel` option, so several topologies share one coordinator and scheduler: each channel holds one instance, with its own groups, state values, versions, stale-write fencing, publisher, and deliveries, and the same group and state names in two channels do not meet. A second instance on a channel already in use throws, even without a publisher. The default channel keeps its outbox channels (`durability.topology` and `durability.topology.<state>`), so publications and deliveries pending across the upgrade still go out; other channels use JSON outbox channel names that cannot collide. A migration adds an `owner_channel` column to the topology tables and moves existing groups, states, and write records to `default`. Downgrading refuses to discard rows of other channels; delete them explicitly first.

### Patch Changes

- a519750: Reconcile newly attached channels even when an earlier alarm refresh is still committing, so retained work cannot lose both its physical alarm and in-memory timer.
- a519750: Prevent zero-delay alarm loops when slow operations or semaphore callbacks share a scheduler with other helpers. Keep active work's physical alarm fallback, but exclude it from in-memory timers and continue requesting permits while admission or completion checks are pending.
- 7cf3c94: Retry a failed alarm run in memory before the fallback alarm. A run that failed on a transient storage fault used to leave all due work to the fallback alarm, `alarmMinDelayMs` away (15 s by default). A semaphore client whose claim report was due in that run then reported after the holder's grant window (10 s by default) had reclaimed the grant, and under sustained faults queued items could stop being admitted. The in-memory timer now retries after 1 s, doubling up to the fallback while runs keep failing; the fallback alarm is still armed.
- Updated dependencies [7ee249e]
  - @durability/transforms@0.6.1

## 5.1.0

### Minor Changes

- e25ac53: Add the experimental `DurabilitySchedule` capability, exported from `durability/experimental`: one versioned recurring schedule per Durable Object whose ticks start overlapping, individually tracked runs, bounded by `maxConcurrentRuns` and queued durably beyond it. A tick inserts its run in the transaction that advances the stored next tick, so a tick fires at most once without retaining finished runs, and missed ticks collapse into one run. While runs are in flight the alarm invocation stays open and hands off before the wall-time limit; a run left running by a previous instance is reported as errored with `ScheduledRunInterruptedError` instead of re-run. Each outcome is persisted, delivered to `onOutcome` at least once with capped retries and a `dead_lettered` lifecycle event, and the run's row is deleted on delivery, for four rows and one `setAlarm()` written per run. Each tick can fire a fixed `jitterMs` after its nominal time, given as an offset or as `{ maxMs }` for one picked at random per version, to spread objects sharing an expression; runs and outcomes carry both the nominal `scheduledTime` and the firing time `dueAt`. `durabilityScheduleMigrations` creates its two tables under their own migration name and adds the jitter columns in `durability_0014_add_schedule_jitter`.

  Add an experimental `liveTimers` scheduler option that starts due work from exact in-memory timers and keeps long handlers from delaying newly due work, with the physical alarm kept as the eviction fallback, and an experimental `cancel()` on each named alarm method that deletes its pending occurrence.

  Add an `onAlarmRetry` scheduler option, called best effort with the serialized error, the retry delay, and the platform retry count whenever an alarm run fails and the scheduler re-arms its fallback alarm.

  A migration applied in a call no longer also rewrites its own stored down script in that call, saving one row written per newly applied migration.

### Patch Changes

- cac1bfe: Reduce redundant SQL calls and row writes without changing scheduling or retry behavior. Semaphore queues read their next pending time in one statement and skip unchanged key updates. Fanout and outbox claims persist their attempt number and existing retry deadline in a single update, retaining generation fencing and transaction rollback semantics.

## 5.0.0

### Major Changes

- c4ec65f: Lifecycle events no longer carry handler results by default. `onLifecycleEvent` and `lifecycle(hook)` emit structural metrics fields and a normalized `{ name, message }` error, but omit the `completed` settlement's `result` so events are safe to forward to shared telemetry sinks without leaking result content. Pass `includeResults: true` to `Durability` to restore the result on `completed` events for trusted hooks (for example, bridging results to a WebSocket).

  This is breaking: the typed `result` on a `Durability` operation's `completed` event is now optional, and existing hooks that read `event.result` receive `undefined` unless they opt in. Persisted results and `getResult` are unchanged.

### Minor Changes

- 281b7fd: Add `memoize(key, callback)` to durable operation and named alarm handlers. Once a key's callback succeeds, its result is persisted and every later call with that key, in a retry or in the same attempt, returns it instead of running the callback; a callback that throws persists nothing and runs again. A call for a key whose callback is still running rejects instead of waiting on it. Results live in a new `durability_memos` table shared by `Durability`, `DurabilityAlarms`, and `DurabilityFanout`, and are deleted in the transaction that settles the operation or alarm occurrence, when a named alarm is rescheduled, by `purgeBefore`, and when a helper's schema is reverted. A result that is not JSON-serializable fails the work with the new `DurableMemoSerializationError`.

  Fanout messages get the same `memoize`, scoped to one message and target and deleted when the delivery is acked or dead-lettered. One record may memoize at most `maxMemosPerRecord` (1,000) keys of at most `maxMemoBytes` (1 MiB) each; exceeding either fails the work with the new `DurableMemoLimitError`. `DurabilityTracker` records of pending operations and alarms list their memoized keys as `state.memoized`.

### Patch Changes

- 281b7fd: Construct helpers with one read per capability when its schema is already current, instead of re-running the migration bookkeeping on every Durable Object wake. A construction of `Durability` and `DurabilityAlarms` on a migrated object now runs 3 statements instead of 21, so a wake that hits a transient storage error is far less likely to fail before it reaches pending work. A missing or older history table, a pending or newer migration, a changed `down` script, or any failure of the read still runs the full migration.
- 7173122: `DurabilityLog` redelivers a whole leased range after retention flushed part of it to cold storage. A nacked or expired range spanning a cold segment boundary, or a segment and the hot window, was redelivered with only the records of its first segment, so a consumer acking it would skip the rest unseen.

  A leased consumer's cursor also advances over an acked range that retention trimmed part of; such a range was skipped when computing the cursor, which then never moved again.

  When a late range is acked, the cursor now passes every range acked behind it; it advanced at most `maxBatchSize` ranges per ack, and stopped behind the rest for good if no further ack came.

  Skipping a poison range also advances the cursor; when the poison range was the last one, the cursor stayed in front of it until some later ack.

## 4.3.0

### Minor Changes

- f30c81a: Add a build-time dev mode. Defining `__DURABILITY_DEV__` as `true` logs every public call, storage access, SQL statement, and lifecycle event as structured, sequence-numbered `console.debug` entries, so deterministic simulation tests can print or capture a full transcript. Production builds that define it as `false` drop the tracing code.
- c7e83a8: Add the experimental `DurabilityTopology` to `durability/experimental`. A coordinator Durable Object holds the membership of shard groups, publishes each group's snapshot to a read store, and drives every member to the latest value of each state channel, both over `DurabilityOutbox` channels. Readers use `DurabilityTopology.client`, which caches and validates snapshots and never contacts the coordinator unless the application opts into a fallback.
- 59f6c3a: Add `migrate` for an application's own SQLite schema. It applies and reverts `{ name, up, down }` migrations the way durability migrates its tables, stores each `down` script so older code can revert up to two unknown migrations, and keeps the history in its own table (`schema_migrations` by default).

### Patch Changes

- 37b81b5: `DurabilityLog` leased consumers no longer wedge when retention trims records they have not finished. A range awaiting redelivery (nacked or expired) that retention trimmed made every `lease()` re-claim it and throw `LogTruncatedError`, so nothing past it was delivered again; `lease()` now throws once, drops the trimmed offsets from the range, and continues from the retained records. A leased consumer's cursor also moves past offsets trimmed before they were ever leased, instead of staying behind every acked range.
- e99d557: A scheduler checks each capability's schema once, however many helpers of that kind attach to it. Several outbox channels, a semaphore queue's internal outbox, or `DurabilityTopology` on outbox channels each re-ran the same migration check on every construction, adding statements (and chances to hit a storage error) to every wake of the object.
- 19f4541: `DurabilitySemaphoreQueue` (experimental) renews leases that have permits in use. A client reported a lease only with a permit request or when its counts changed, so a client running long work with nothing else queued let the lease expire at the holder, which then leased the same permits again and exceeded the limit. The queue now reports such a lease at half its lifetime at the holder, on its own alarm.

  The holder no longer forgets a lease nobody reported for `ttlMs`: it retires it and keeps its permits counted until the client reports what it drew and released, as it does for claimed grant permits. A client cut off from the holder for longer than the TTL could otherwise have its running work's permits leased again. The queue reports a stopped lease until the holder confirms it settled.

  The queue also recovers faster from faults: claim and release reports retry at most every 5 seconds instead of backing off for minutes (a claim the holder has not heard about within `grantTimeoutMs` is reclaimed), and a request whose reply cannot be applied is retried after the retry delay instead of waiting for the request deadline.

- Updated dependencies [9a21161]
  - @durability/transforms@0.6.0

## 4.2.0

### Minor Changes

- edaae65: Add experimental `DurabilityOutbox` (`durability/experimental`), keyed latest-state publication for application-owned Durable Objects. Stage the newest value for a key in the same transaction as the state it describes; the outbox coalesces superseded versions and republishes the newest one until `publish` acknowledges it. Several named channels share one scheduler and one set of tables.
- de341a2: `DurabilitySemaphore` can hand clients leases — blocks of permits drawn locally with no round trip — with three provisioning modes: `strict` (leases share the limit with grants, grants first), `under` (a reserve inside the limit is kept for leases), and `over` (a separate budget above the limit). `DurabilitySemaphoreQueue` draws from leases for queued items, treats drawn permits as one-shot, and reports `drawn`/`released` high-water marks through its outbox channel; `AdmittedItem.via` reports whether an item was admitted through a grant or a lease.
- 154b54d: Add experimental `DurabilitySemaphoreQueue` (`durability/experimental/semaphore`): the client half of `DurabilitySemaphore`. It queues items per semaphore key in arrival order, requests permits from the holder, admits items once their claims are confirmed, and publishes claims and releases through an internal `DurabilityOutbox` channel as cumulative counts. `DurabilityOutbox` gains a package-internal in-transaction staging path so helpers built on it commit their reports atomically with their own rows.
- 5df85e6: Add experimental `DurabilitySemaphore` (`durability/experimental/semaphore`): one concurrency limit held in an application-owned Durable Object and shared by many client Durable Objects. Requests are allocated in arrival-ordered rounds, groups may carry their own ceiling, and clients report claimed and released permits as cumulative counts so replays never free capacity twice. `DurabilitySemaphore.client()` mirrors `DurabilityRouting.client()`.

### Patch Changes

- Updated dependencies [5df85e6]
  - @durability/transforms@0.5.0

## 4.1.2

### Patch Changes

- 20fdbb1: Keep the physical alarm armed when an alarm run fails. The platform drops an alarm after a limited number of failed deliveries, and a storage error while a helper reconciled its alarm propagated as such a failure, so enough in a row left pending operations, named alarms and deliveries with nothing scheduled until some request happened to write. A failed run now arms the alarm at `alarmMinDelayMs` and reports `durability.alarm.failed`; only a failing `setAlarm` still reaches the platform.

## 4.1.1

### Patch Changes

- da530e2: Accept `undefined` properties and array elements in payloads, results, log bodies and socket events, treating them as `JSON.stringify` does (dropped and `null` respectively). Previously any value that merely contained an `undefined`, such as the lifecycle event of an operation or named alarm whose handler returned nothing, was rejected, so forwarding `lifecycle` to a `DurabilitySocket` or into another operation failed for those handlers.

## 4.1.0

### Minor Changes

- aeaa730: Reject reuse of a durable operation ID with a different payload. Registering the same ID for the same operation with the same data (compared canonically, so object key order does not matter) stays a no-op; a different payload now throws `DuplicateDurablePayloadError` instead of being dropped silently, matching how fanout treats a reused `deduplicationKey`.

## 4.0.0

### Major Changes

- 30cffc9: Drop support for KV-backed Durable Objects. Durability now requires a SQLite-backed class (`new_sqlite_classes`). The `storageBackend` scheduler option and the `DurabilityStorageBackend` type are removed. Records written by the KV backend are not migrated; drain or copy them before upgrading.

### Minor Changes

- 56a2019: Add the experimental `DurabilityTracker` under `durability/experimental`. It lists work from operations, named alarms, and custom `TrackedSource` implementations, either as handles with `get()` and non-polling `wait({ timeoutMs })` that work over Workers RPC and Cap'n Web, or as plain records for JSON transports such as `DurabilitySocket`. Nothing is added to the root entry point or to the public types of `Durability` and `DurabilityAlarms`.
- c9e3f59: Add `ackOnReturn` to fanout deliver targets, which acknowledges every message a consumer leaves unsettled in one transaction when `deliver` returns, and `batchDelayMs` to fanout, which holds first deliveries so messages enqueued together share one batch.
- 41d2dca: Drop terminal fanout deliveries when no `dlq` is configured instead of retaining them with a 60-second retry, which kept the Durable Object awake indefinitely. The `terminal` lifecycle event still reports each dropped delivery.
- 9b31346: Add opt-in consumption leases to `DurabilityLog`, so several workers can
  consume one log in parallel without two of them receiving the same offsets.

  `read` plus `commit` is enough for a single worker per consumer, but two
  pollers sharing a consumer name both read the same page and both process it.
  `lease` records a claimed range durably before returning its records, so a
  concurrent caller gets nothing instead of the same offsets, and a range is held
  until it is acked, nacked, or its lease expires.

  Redelivery issues a fresh batch id, which fences the previous holder: a stale
  or repeated settlement throws `LogLeaseError` rather than committing a range
  another worker now owns. `maxParallelism` allows several ranges in flight per
  consumer, and acking commits only over an unbroken run of settled ranges, so
  parallel consumption never skips offsets that someone is still working on.
  Leases are durable, so eviction mid-flight releases nothing early, and a range
  flushed to cold storage while held is rehydrated on redelivery.

  `maxAttempts` bounds endless redelivery of a failing range, but only alongside
  `onPoison`: without somewhere to send the records, blocking the consumer beats
  silently dropping them. An exhausted range is marked skipped durably before the
  callback runs, and the commit then advances over it. Leases add a `logLeases`
  migration capability, applied only when the option is set.

- 1e36a24: Add `DurabilityLog`, a composable capability for a retained, offset-addressed
  record log on an application-owned Durable Object.

  Where fanout deletes a record once every target settles it, a log retains
  records so consumers can rewind, start from the beginning, or read the same
  history independently at different speeds. `append` commits a batch atomically
  and returns each record's offset; supplying a key makes a repeated append
  return the original offset instead of duplicating the record. Consumers pull
  with `read` and own their position through monotonic per-consumer cursors that
  a late commit cannot rewind, and `load` reports the furthest-behind cursor so
  routing can weigh partitions by consumer lag.

  `trim` enforces `maxAgeMs`, `maxRecords`, and `maxBytes` retention, the last
  capped at `maxLogBytes` (1 GiB) because an object holds a hot window rather
  than an unbounded log. Retention has two destinations: without cold storage
  expiring records are deleted, and with it they are flushed and stay readable.
  A `cold.write` returns a locator recorded in a durable segment index before the
  records are deleted, so a crash leaves a readable segment rather than records
  pointing nowhere, and a failed write retains them in the object. `cold.read`
  makes a flush rehydratable, so a consumer reading a flushed offset is served
  from external storage transparently; `forgetColdBefore` mirrors an external
  lifecycle rule, and a segment the index outlived surfaces as truncation.

  Retention still ignores cursors, so a consumer slower than everything readable
  reads a `LogTruncatedError` naming the oldest readable offset rather than
  silently skipping records. Records persist through a new `log` migration
  capability.

- 83278bf: `conn.on.resync` now receives `{ names }`: the outbound events whose subscribers start without history. It fires for newly subscribed names on a live connection as well as for every name when replay fails, so a collection added later can seed itself without a connection-wide reload.
- 86bd0a9: Add `DurabilitySocket` (`durability/socket`) and `DurabilitySocketClient` (`durability/client`): typed WebSocket RPC and event push between browsers and a Durable Object over hibernatable WebSockets. Inbound handlers are validated with any Standard Schema validator, outbound events become typed methods on the socket, every event is persisted to SQLite with a sequence number so reconnecting clients replay what they missed or are told to resync, and `on.lifecycle` can stream `Durability` progress to browsers. Each helper now also exposes `lifecycle(hook)` to attach additional lifecycle hooks after construction, and operation `completed` events carry the handler's typed `result`.

### Patch Changes

- 9222234: Claim a whole fanout delivery batch in one storage transaction instead of one per message. A delivery pass previously cost O(batch) commits (each reconciling the alarm), which capped a shard's throughput well below what its enqueue path could take.
- fe89294: Keep the SQLite fanout pending-delivery count in memory (hydrated once per object lifetime, kept exact by inserts and removes, recounted after a failed transaction or purge) instead of counting the table on every enqueue, and fetch due deliveries with two indexed queries instead of one sorted scan. Both previously cost O(backlog) per call, so a shard that fell behind fell further behind.
- Updated dependencies [04943a3]
- Updated dependencies [24d0f4a]
  - @durability/transforms@0.4.0

## 3.0.1

### Patch Changes

- 2439c38: Run near-term work at its scheduled time with an in-memory timer, while keeping the physical alarm behind the configurable 1-to-15-second `alarmMinDelayMs` fallback.

## 3.0.0

### Major Changes

- 5536a95: Split durability into independent `Durability` and `DurabilityAlarms` classes that own their storage and migrations, sharing one physical alarm and concurrency pool through `DurabilityScheduler`. Add a KV-only storage backend behind a storage abstraction; SQLite remains the default. Replaces `createDurability`, `migrateDurability`, and `durabilityMigrations`; the combined v2 migration history is translated automatically, history rows now store their `down` scripts so downgrades revert unknown migrations (bounded to two), and migration batches apply atomically. `workers-qb` is no longer a dependency. The lint rule `alarm-runner-only` now recognizes the class constructors.

### Minor Changes

- c7d09c2: Add composable routing and fanout capabilities for application-owned Durable Objects, rather than a queue factory or generated shard/consumer classes. `DurabilityFanout` atomically accepts batches with frozen static target IDs and independently delivers to consumer or storage targets on SQLite and KV backends. Acceptance results include rolling in-memory ingress/egress completion counts, durations, in-flight work, and durable backlog. Per-target settlement supports ack, millisecond retry, durable dead-letter intent, and target-specific redrive. Storage destinations are plain write functions, so archives and dead letters share one `StoredMessage` envelope and ship no storage interface or adapter: applications write to R2, DO storage, or anything else in a callback, and own reading entries back, retention filtering, and lifecycle rules for redrive.

  `DurabilityRouting` supplies DO-side telemetry and a client with adaptive or user-supplied sharding, location hints, caller context, and the actual transforms `.with(transform, options)` API. Routing invokes one chosen application RPC per push and leaves retry/shard decisions to the caller. The Vite plugin injects routing target export names from application classes validated against Wrangler; lint recognizes fanout alarm delegation. Include typechecked examples composing the capabilities without queue sugar.

### Patch Changes

- Updated dependencies [c7d09c2]
  - @durability/transforms@0.3.0

## 2.1.0

### Minor Changes

- 0999d54: Extract the durability packages into a dedicated monorepo and add named alarm support.
- ff27153: Harden attempt limits, timeout overlap, retry/result failures, shared concurrency, generation-safe purging, and lifecycle metrics.

### Patch Changes

- Updated dependencies [0999d54]
  - @durability/storage@0.1.1
