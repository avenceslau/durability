---
'durability': minor
---

Write less per `DurabilitySchedule` tick when nothing consumes outcomes, and keep long runs alive when a long alarm hands over to a new one.

**Performance: `onOutcome` is now optional on `DurabilitySchedule` (experimental).** Without it, a run that starts right away is not stored, so a tick writes one row and one alarm in two transactions, instead of four rows and one alarm in four. A tick still starts at most once, and runs waiting for a slot are still stored.

- **What you give up:** a run lost to eviction, reset or redeploy is no longer reported, not even through `onLifecycleEvent`.
- **When you remove `onOutcome` from an existing schedule,** its undelivered outcomes and interrupted runs are deleted on the next alarm pass and are not run again.

**Bug fix: runs could be lost when an alarm reached `alarmHandoffMs`.** A schedule tick, a settling run or any other write between the handoff and the new alarm could move that alarm to the next tick or delete it. The object could then be evicted with its runs still in flight. The alarm now stays at most `alarmMinDelayMs` away until it starts or the work settles. The fallback alarm of a failed alarm run is kept the same way.

**Nothing breaks:** schedules that keep `onOutcome` store and report runs as before, and there is no migration.
