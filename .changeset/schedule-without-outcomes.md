---
'durability': minor
---

Make `onOutcome` optional on `DurabilitySchedule` (experimental). Without it, a run that starts right away is not stored, so a tick writes one row and one alarm instead of four rows and one alarm. A tick still starts at most once, and runs waiting for a slot are still stored.

**What you give up:** a run lost to eviction, reset or redeploy is no longer reported, not even through `onLifecycleEvent`. Schedules that keep `onOutcome` behave as before.

**When you remove `onOutcome` from an existing schedule,** its undelivered outcomes and interrupted runs are deleted on the next alarm pass and are not run again.
