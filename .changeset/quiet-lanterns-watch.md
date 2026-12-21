---
'durability': patch
---

Prevent stale callbacks from reaching a replacement actor’s state in `DurabilityMachine`, and prevent a timer already listed for delivery from firing on a newly started instance under a reused key.
