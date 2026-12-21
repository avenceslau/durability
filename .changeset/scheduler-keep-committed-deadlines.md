---
'durability': patch
---

Keep the physical alarm for committed work when a synchronous write overlaps alarm reconciliation or surrounding transactions roll back. Previously the scheduler could delete or delay the alarm, leaving work stranded after eviction.

If setting an earlier in-memory timeout throws, the shared timer now tries to restore the previous deadline before returning the error.
