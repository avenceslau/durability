---
'durability': patch
---

Drop the outbox `created_at` index (`durability_outbox_created_idx`), which no query reads, with the `durability_0030_outbox_drop_created_index` migration. Every stage and acknowledgement rewrote its pages, so each now writes one page fewer; this also applies to the topology and semaphore queue outboxes. Rolling the migration back recreates it.

**Nothing breaks:** the migration runs when the outbox is constructed, as the others do.
