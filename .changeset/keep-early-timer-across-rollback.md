---
'durability': patch
---

Run nearby work on time when a transaction that cancelled or postponed it rolls back. The in-memory timer was cleared by the change but not restored by the rollback, so the work waited for the fallback alarm, up to `alarmMinDelayMs` later. The scheduler now keeps that timer until it fires; if the change did commit, the extra run finds nothing due.
