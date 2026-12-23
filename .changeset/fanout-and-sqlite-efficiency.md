---
'durability': patch
---

Reduce SQLite work during fanout delivery and on Durable Object wake. No application code changes are required.

- `DurabilityFanout` skips targets with no deliveries due while still waiting for in-flight deliveries. It schedules retries for a failed batch in one transaction without overwriting newer claims.
- `migrate()` checks current schemas without opening a write transaction, including for custom primitives registered with `DurabilityScheduler.define()`.
- `Durability` returns newly inserted operations without reading them back from SQLite.

The reversible `durability_0039_fanout_fresh_index` migration separates first attempts from due-time lookups to reduce index writes on retries. If you plan to roll back, check whether the target release still limits automatic downgrades to two unknown migrations per primitive.
