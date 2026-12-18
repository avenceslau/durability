---
'durability': patch
---

Fix semaphore allocation after a live limit reduction. Existing grants and leases now count against the combined ceiling in both allocation passes and in `usage().available`. Work already admitted is not cancelled. A reported unknown lease also reduces grant capacity in the reporting round when leasing is enabled. Disabling leases now stops issuance without forgetting outstanding permits, and the holder still processes their retirement and release reports.
