---
'durability': patch
---

Add `DurabilityScheduler.destroy()`, which deletes everything a Durable Object stores, with its alarm, once its work is over. No new attempt or outbox publication starts after the call, running attempts and a publication in flight are waited for up to `waitMs` (default 30 seconds), attempts still running are then aborted with `DurabilityDestroyedError`, and the storage and alarm are deleted in one turn. Afterwards every write through a helper on the scheduler throws `DurabilityDestroyedError`.

**Nothing breaks:** the method and the error are new.
