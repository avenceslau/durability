---
'durability': patch
---

Reduce SQLite reads, writes and transactions across fanout deliveries, schema migrations and operation registration:

- Replace `durability_fanout_deliveries_due_idx` and `durability_fanout_deliveries_channel_pending_idx` with a `next_attempt_at` index and a partial first-attempt index (`durability_0039_fanout_fresh_index`), keeping earliest-pending lookups and retries indexed without rewriting the first-attempt index on retries or dead-lettering.
- Batch failed `DurabilityFanout` delivery retries into one storage transaction while preserving per-delivery storage errors and skipping reclaimed rows.
- Check the migration history table read-only in `migrate()` so current schemas—including custom `DurabilityScheduler.define()` primitives—skip opening `transactionSync()` on wake.
- Skip the redundant `readCall()` lookup after a fresh operation insert in `Durability`.
