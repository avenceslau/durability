---
'durability': patch
---

Add `DurabilityMachine` (experimental, `durability/experimental/xstate`), which runs an XState 6 machine durably in a Durable Object. Each event is one synchronous commit of the snapshot and its timers, which joins the caller's transaction. The machine's actions run inside that commit; `after`, state `timeout` and invoke `timeout` are durable timers; actors made with `createAsyncLogic` or `createCallbackLogic` run in memory while their state is active and start again after an eviction. Instances can be keyed, and a final state can destroy the object's storage once every outbox has delivered. Durable messages are staged in a `DurabilityOutbox` in queue mode from an action. The machine's tables are added by the `durability_0036_create_machines` migration.

`xstate@6.0.0-beta.8` is an optional peer dependency, pinned to that version.

**What you must do:** nothing unless you use `durability/experimental/xstate`. To use it, install `xstate@6.0.0-beta.8`, exactly that version, and write the machine in XState 6 syntax. A project that already depends on another XState version is told of an unmet peer dependency by its package manager, whether or not it imports `durability/experimental/xstate`, until it moves to that version.
