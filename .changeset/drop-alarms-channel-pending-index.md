---
'durability': patch
---

Drop the `durability_alarms_channel_pending_idx` index with the `durability_0028_alarms_drop_channel_pending_index` migration. `durability_alarms_pending_idx` already serves every query for pending alarms, including one channel's due alarms, so the extra index only added a page to every write that schedules, retries or fails a named alarm. Reverting the migration recreates the index.

**Nothing breaks:** the migration runs when the helper is constructed, as the others do. A rollback with `DurabilityAlarms.migrate(context, target)` to an earlier target also reverts it and lists it in `rolledBack`.
