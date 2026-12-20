---
'durability': patch
---

A redelivered alarm run (`isRetry`) now arms the physical alarm `alarmMinDelayMs` ahead before it does anything else. The platform drops an alarm after a fixed number of redeliveries of the same alarm time, including runs that die without throwing, so pending work could be left with no alarm; a new alarm time starts a new budget.

**Nothing breaks:** the helpers' API and the order work runs in are unchanged. A redelivered run makes one more alarm write.
