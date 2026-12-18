---
'durability': minor
---

Add `DurabilityScheduler.register()` for custom SQLite-backed work. Each source supplies its next deadline and a synchronous handler, sharing the object's alarm and concurrency limit with built-in helpers. Use the returned `commit()` handle to update rows and reconcile the alarm atomically. Export `SchedulerSource` and `SchedulerRegistration` from `durability`.
