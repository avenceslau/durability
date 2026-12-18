---
'durability': patch
---

Acknowledge a fanout storage target's successful writes in one transaction per batch instead of one per message, so archiving a batch commits once rather than once per message. Writes that finish before an attempt times out are still acknowledged after the timeout, under a deadline of their own.

**Nothing breaks:** the storage target's contract and the delivery identity it receives are unchanged.
