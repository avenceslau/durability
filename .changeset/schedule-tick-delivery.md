---
'durability': patch
---

Prevent `DurabilitySchedule.reschedule()` from replaying ticks after a jitter increase, reject unsafe jittered firing times, and start queued runs before new ticks after eviction. The automatic `durability_0038_schedule_start_after` migration records the search boundary for new versions. Downgrading drops that boundary.

Wait for the recorded outcome to commit before delivery, isolate lifecycle event errors from delivered outcomes, and keep earlier outcome retries on the alarm while a timed-out run still holds its slot.
