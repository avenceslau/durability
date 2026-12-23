# @durability/lint

## 0.9.0

### Minor Changes

- 9494ef9: `durability()` now enables all rules by default, including the `workflows` and `opinionated-cf` groups. Upgrading from 0.8 can surface new lint errors. `no-console-outside-step` remains a warning.

  Use `durability({ all: false })` for the previous core-only default. Explicit group settings still take precedence. The standalone JSON presets are unchanged.

## 0.8.0

### Minor Changes

- dab3c15: Add the typed `durability()` helper for `oxlint.config.ts`. It enables core rules by default and lets you opt into Workflows and Cloudflare architecture checks or enable every group with `durability({ all: true })`.

### Patch Changes

- 161eb28: Use explicit `null` for missing internal values across private fields and internal helpers while keeping public types, option defaults, and runtime contracts unchanged.

## 0.7.0

### Minor Changes

- a55156d: Add `no-wait-until-in-durable-object`, which rejects `ctx.waitUntil()` and `state.waitUntil()` in Durable Object classes, directly or through a called function. In a Durable Object, `waitUntil()` only delays hibernation and eviction for up to 15 minutes; the work is lost if the object is evicted or reset first, so await it or finish it from an alarm instead.

## 0.6.0

### Minor Changes

- bd9ff77: Add `durability/require-hono` (`error`) to the opt-in `opinionated-cf` category and preset to require Worker HTTP entrypoints to route inbound `fetch` requests through Hono while excluding Durable Objects, outbound `fetch` calls, RPC-only Workers, non-HTTP handlers, and non-entrypoint helpers and tests.
- 29ce916: Add two opt-in categories and presets while keeping existing defaults unchanged:
  - `opinionated-cf` (`categories['opinionated-cf']` and `./opinionated-cf.json`): `one-durable-object-per-worker`, `workflow-await-promises`, `no-zero-retries`, and `service-worker-layout`.
  - `workflows` (`categories.workflows` and `./workflows.json`): `no-nested-steps`, `no-step-outer-mutation`, `no-workflow-event-mutation`, `no-nondeterminism-outside-step`, `deterministic-step-name`, `no-unsafe-promise-race`, `await-workflow-steps` (errors), and `no-console-outside-step` (warning), with automatic deduplication when overlapping rules are enabled together.

## 0.5.2

### Patch Changes

- 47c3905: `abort-after-sync` accepts synchronous code that does not write to storage between `await ctx.storage.sync()` and `ctx.abort()`, such as disposing a helper, aborting an `AbortController` or logging, and an `abort()` in an `if` or `switch` branch, labelled block or `try`, `catch` or `finally` block after the `sync()`. An `await`, a storage write, a call that is passed the state or its storage, or a called function that writes in between is still rejected.

## 0.5.1

### Patch Changes

- 8225861: Accept oxlint 1.73.0 or newer as a peer instead of exactly 1.73.0.

## 0.5.0

### Minor Changes

- 8265d64: Follow calls into methods of the same class and functions declared in the same file. `no-alarm-changes-in-constructor`, `no-alarm-changes-in-alarm-handler`, `no-delete-all-in-transaction`, `no-deferred-storage-writes`, `transaction-sync-callback` and `alarm-runner-only` now report a call that leads to the problem, and `abort-after-sync` accepts awaiting a function that ends by syncing.
- 8265d64: Add `no-alarm-changes-in-constructor`, which rejects `setAlarm()`, `deleteAlarm()` and durability calls that schedule work in a Durable Object constructor or instance field initializer, where they run again on every load and replace the pending alarm.

## 0.4.0

### Minor Changes

- 09747f7: Add five rules for Durable Object storage and alarm behaviour: `abort-after-sync` requires `await ctx.storage.sync()` directly before `ctx.abort()`, `no-deferred-storage-writes` rejects storage writes that start after the request can respond, `transaction-sync-callback` rejects async `transactionSync()` callbacks, `no-delete-all-in-transaction` rejects `deleteAll()` inside transaction callbacks, and `no-alarm-changes-in-alarm-handler` rejects `setAlarm()` and `deleteAlarm()` inside `alarm()`.

## 0.3.1

### Patch Changes

- 661d392: `alarm-runner-only` now follows imports from `durability`, so a helper constructed under an alias (`import { Durability as Jobs } from 'durability'; new Jobs(...)`) or through a namespace import (`new durability.Durability(...)`) is checked like `new Durability(...)`. Before, both forms let a class skip its `alarm()` delegation without a report.
- 661d392: `durability-migrations-only` now recognizes `DurableMigrations` imported from `durability`, the form the `durability` README documents. Migration lists typed through that import were reported as "CREATE TABLE statements must be declared in DurableMigrations."

## 0.3.0

### Minor Changes

- bfb08ea: Add the `transform-next-once` rule to report transform handlers that invoke their `next` function more than once.

### Patch Changes

- c6d97b6: Reject durability classes that omit alarm delegation or write physical alarms directly.

## 0.2.0

### Minor Changes

- 5536a95: Split durability into independent `Durability` and `DurabilityAlarms` classes that own their storage and migrations, sharing one physical alarm and concurrency pool through `DurabilityScheduler`. Add a KV-only storage backend behind a storage abstraction; SQLite remains the default. Replaces `createDurability`, `migrateDurability`, and `durabilityMigrations`; the combined v2 migration history is translated automatically, history rows now store their `down` scripts so downgrades revert unknown migrations (bounded to two), and migration batches apply atomically. `workers-qb` is no longer a dependency. The lint rule `alarm-runner-only` now recognizes the class constructors.

### Patch Changes

- c7d09c2: Add composable routing and fanout capabilities for application-owned Durable Objects, rather than a queue factory or generated shard/consumer classes. `DurabilityFanout` atomically accepts batches with frozen static target IDs and independently delivers to consumer or storage targets on SQLite and KV backends. Acceptance results include rolling in-memory ingress/egress completion counts, durations, in-flight work, and durable backlog. Per-target settlement supports ack, millisecond retry, durable dead-letter intent, and target-specific redrive. Storage destinations are plain write functions, so archives and dead letters share one `StoredMessage` envelope and ship no storage interface or adapter: applications write to R2, DO storage, or anything else in a callback, and own reading entries back, retention filtering, and lifecycle rules for redrive.

  `DurabilityRouting` supplies DO-side telemetry and a client with adaptive or user-supplied sharding, location hints, caller context, and the actual transforms `.with(transform, options)` API. Routing invokes one chosen application RPC per push and leaves retry/shard decisions to the caller. The Vite plugin injects routing target export names from application classes validated against Wrangler; lint recognizes fanout alarm delegation. Include typechecked examples composing the capabilities without queue sugar.

## 0.1.1

### Patch Changes

- 0999d54: Extract the durability packages into a dedicated monorepo and add named alarm support.
