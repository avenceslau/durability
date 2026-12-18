---
'durability': patch
---

Fix semaphore allocation after a live limit reduction. Existing grants and leases now count against the combined ceiling in both allocation passes and in `usage().available`. Work already admitted is not cancelled. A reported unknown lease also reduces grant capacity in the reporting round.
