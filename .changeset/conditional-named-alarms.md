---
'durability': minor
---

Schedule a named alarm with `{ ifAbsent: true }` to initialize it once or `{ ifEarlier: true }` to coalesce requests at the earliest deadline. Both options preserve pending retries.
