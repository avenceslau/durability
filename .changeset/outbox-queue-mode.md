---
'durability': patch
---

`DurabilityOutbox` (experimental, `durability/experimental`) delivers a channel in one of two modes, chosen with the new `mode` option. `mode: 'replace'`, the default, is the outbox as it was: a key holds its newest value, and due keys are published in batches with `publish`. `mode: 'queue'` delivers every staged entry with `deliver(entry)`, one at a time, first in, first out across the channel, never merged or replaced; each entry is retried with the library's retry options until it is delivered or dead-lettered, and a dead-lettered entry does not hold up the ones behind it.

`stage(key, value)` and `stageSync(key, value)` are the same calls in both modes and return a number: the value's version in replace mode, the entry's position in its channel in queue mode. In queue mode the key is the entry's identity, which the receiver deduplicates on, and staging a key again while the channel still holds its entry writes nothing.

In queue mode, `onDelivered(entry, reply)` and `onDeadLettered(entry, error)` run synchronously inside the commit that deletes the settled entry, so a write made there commits with the settlement or not at all. A handler that throws or returns a promise rolls the settlement back, and the entry is delivered again after 15 seconds. `DurabilityScheduler.destroy()` waits for a queue-mode delivery in flight as it does for a publication, and aborts its signal with `DurabilityDestroyedError` once it stops waiting.

`DurabilityOutboxConfig` is a union on `mode`: an option of the other mode is a type error and a construction error, as are `retries.maxAttempts` in replace mode, which retries until acknowledged, and a `retries.delay` that is not a function. One channel belongs to one outbox, whichever its mode. Lifecycle events of outbox entries carry the `mode` of their channel.

Entries in queue mode are one row each in the new `durability_outbox_queue` table, added by the `durability_0035_create_outbox_queue` outbox migration.

**What breaks, and what to change:**

- `retries.maxAttempts` on an outbox without `mode: 'queue'` now throws when the outbox is constructed; it was ignored. Remove it, or use queue mode.
- A `retries.delay` that is not a function now throws when the outbox is constructed; it used to fall back to 60 seconds at every retry. Pass a function.
- `DurabilityOutboxConfig` is now a union of the two modes' options. Types derived from it with `Omit` or `Pick` no longer tell the modes apart: narrow it to one mode first, for example with `Extract<DurabilityOutboxConfig<Value>, { mode: 'queue' }>`.
- Lifecycle events of outbox entries have the new field `mode`. Code that builds such events itself, for example in tests, must set it.
