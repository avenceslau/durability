---
'@durability/tenet': patch
---

Fix `tenet --migrations` reporting incomplete analysis when a migration object is exported directly with `export default` and imported into a migration list. Tenet now checks it just like a named constant, without running application code.
