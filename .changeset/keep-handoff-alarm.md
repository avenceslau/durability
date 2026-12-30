---
'durability': patch
---

Keep the object in memory after a long alarm hands its work over to a new alarm. A schedule tick, a settling run or any other write between the two could move the new alarm to the next tick or delete it, so the object could be evicted and runs still in flight reported as interrupted. The alarm now stays at most `alarmMinDelayMs` away until it starts or the work settles. The fallback alarm of a failed alarm run is kept the same way while other work from that run is still in flight.
