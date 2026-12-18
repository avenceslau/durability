---
'durability': minor
---

Add `DurabilityScheduler.define()` to create reusable SQLite-backed primitives. Construct a definition with `new Sessions({ scheduler, channel: 'users' })`. Queries, mutations and constructor overrides are inferred from the definition. Optional scheduled work shares the object's alarm and concurrency limit; synchronous mutations and scheduled runs commit their writes and alarm updates together.
