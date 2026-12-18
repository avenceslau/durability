---
'durability': patch
---

Drop the `durability_log_records` index on append time with the `durability_0033_log_drop_appended_index` migration. No query used it, and maintaining it wrote an extra database page on every `DurabilityLog` append and trim. A downgrade recreates it.

**Nothing breaks:** the migration runs when the log is constructed, as the others do. A rollback with `DurabilityLog.migrate(context, target)` to an earlier target also reverts it and lists it in `rolledBack`.
