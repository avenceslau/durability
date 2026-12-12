---
durability: minor
---

Add experimental `DurabilityShard` helper for shard-aware Durable Object state splitting across `durability_calls`, `durability_memos`, `durability_alarms`, `durability_outbox`, and `durability_socket_events`, with zero-race snapshot clone alarm fencing via `DurabilityScheduler`, deterministic `claimedByRight` handoff, and post-prune named alarm reconciliation.
