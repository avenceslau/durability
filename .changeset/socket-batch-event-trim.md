---
'durability': patch
---

`DurabilitySocket` deletes events older than its retention window in batches, at most every 100 publishes, instead of deleting the oldest event on every publish. Once a channel holds more than `retention` events, each publish now writes fewer database pages. Replay still reads exactly the newest `retention` events.

**What changes for you:** between two trims a channel's rows in `durability_socket_events` number up to `retention` + 99 (twice `retention` less one when `retention` is below 100). Only code that reads that table directly sees the extra rows; nothing in the API changes.
