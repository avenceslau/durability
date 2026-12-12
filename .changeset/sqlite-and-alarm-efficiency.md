---
'durability': patch
---

Reduce SQLite index write amplification, redundant alarm-reconciliation transactions, and cold-wake migration overhead across durability primitives:

- Replace overlapping and unused secondary indexes with partial covering indexes via reversible index-only migrations (`durability_0027_calls_partial_pending_index`, `durability_0028_alarms_partial_pending_index`, `durability_0029_fanout_compact_indexes`, `durability_0030_outbox_compact_indexes`, `durability_0031_drop_unused_log_appended_idx`, `durability_0032_semaphore_queue_partial_grant_idx`).
- Gate `migrate()` behind a read-only history check so current schemas skip `transactionSync()` on wake, and read `durability_migrations` once per scheduler across all attached helpers.
- Skip redundant `scheduleNextAlarm()` transactions during active `alarm()` passes and on failure settlements that already reconciled the physical alarm, and tighten channel wake resume checks for aligned alarms.
- Batch `DurabilityFanout` storage-target acknowledgements and failed-batch retries into single transactions, skip duplicate `readCall()` lookups on fresh operation inserts, skip deduplication lookups for auto-generated `DurabilityLog` keys while combining sequence/byte counter updates, and skip no-op `DurabilitySocket` retention deletes while wrapping publish + trim in `transactionSync()`.
