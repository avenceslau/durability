---
'durability': patch
---

Store memoized results in a `WITHOUT ROWID` table with the `durability_0029_memos_without_rowid` migration, so saving or deleting a result writes one b-tree instead of the table and its primary-key index. Memoized keys keep the order they were saved in, including results saved before the migration, and reverting the migration restores the previous table.

**Nothing breaks:** the migration copies existing results and runs when `Durability` or `DurabilityAlarms` is constructed. Only code that reads `durability_memos` directly sees the new `saved_order` column and can no longer order by `rowid`.
