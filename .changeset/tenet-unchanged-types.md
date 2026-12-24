---
'@durability/tenet': patch
---

Stop reporting types that didn't change. Results no longer depend on the order files are read in, and a namespaced type such as `Rpc.Serializable` no longer counts as changed when only one checkout has its generated declarations.
