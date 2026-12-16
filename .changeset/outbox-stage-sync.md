---
'durability': patch
---

Add `stageSync(key, value)` to `DurabilityOutbox`, which stages in a synchronous commit that joins the caller's: inside `ctx.storage.transactionSync()` or another helper's synchronous commit, the entry commits with the caller's writes or is rolled back with them, alarm change included. Publication starts from memory without waiting for the alarm, and the `registered` lifecycle event is emitted only once the entry is known to be stored.

**Nothing breaks:** `stage()` is unchanged.
