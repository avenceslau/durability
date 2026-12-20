---
'durability': patch
---

Write fewer pages per fanout delivery. The `durability_0031_fanout_drop_unused_indexes` migration drops `durability_fanout_deliveries_pending_idx` and `durability_fanout_deliveries_created_idx`, which no query reads but every delivery's insert and settlement updated (and each claim, for the pending one). The `durability_0032_fanout_deliveries_without_rowid` migration then stores deliveries in a `WITHOUT ROWID` table keyed by channel and delivery ID, copying existing deliveries, so an insert or settlement no longer also writes a separate primary-key index. Rolling either migration back restores the previous table and indexes with their rows.

**Nothing breaks:** both migrations run when the fanout is constructed and keep pending deliveries. Only code that reads `durability_fanout_deliveries` directly can no longer use its `rowid`.
