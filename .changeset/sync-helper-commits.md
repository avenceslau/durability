---
'durability': patch
---

The scheduler can now write a helper's rows and set the alarm for them in one synchronous commit that joins the caller's, without reading the alarm first. The alarm is set from the time the scheduler last read or wrote, so a commit that leaves it where it is writes no alarm, and it is never deleted while an alarm handler runs. A caller's transaction that rolls the alarm write back is found by a read after the synchronous work, which reconciles the alarm again.

**Nothing breaks:** no helper uses it yet, and the public API is unchanged.
