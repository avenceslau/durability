---
'durability': patch
---

Cancelling a pending named alarm no longer aborts a still-running handler from an earlier occurrence of the same name. `cancel()` still returns whether it deleted a pending occurrence.

`every()` now rounds positive periods up to whole milliseconds before adding them to the clock. If the next deadline is invalid, settlement reports `durability.alarm.recurrence_failed` and stops recurrence without retrying a successful handler. An explicit `raiseActivity()` rejects instead of storing an invalid deadline.
