---
'durability': patch
---

Drop the `durability_calls_channel_pending_idx` index with the `durability_0027_calls_drop_channel_pending_index` migration. It duplicated `durability_calls_pending_idx`, which already finds a channel's due calls, so every registration, retry and settlement wrote one more index page than it needed. Reverting the migration recreates the index.

**Nothing breaks:** the migration runs when the helper is constructed, as the others do. A rollback with `Durability.migrate(context, target)` to an earlier target also reverts it and lists it in `rolledBack`.
