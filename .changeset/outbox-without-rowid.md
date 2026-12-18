---
'durability': patch
---

`DurabilityOutbox` writes fewer rows. Its table is now `WITHOUT ROWID`, keyed by channel and entry, with no secondary index, so a stage writes 2 rows instead of 6 (the entry and the version counter), and a claim, a retry or an acknowledgement writes 1 row instead of 3, 3 and 5. This also applies to the outbox channels of topology and the semaphore queue. The `durability_0034_outbox_without_rowid` migration copies the pending entries into the new table; its `down` restores the previous table with its due and pending indexes, but not the `created_at` index, which no query reads.

**Nothing breaks:** the API is unchanged and the migration runs when the outbox is constructed. An earlier version of the library deployed again reverts it with its stored `down` script.
