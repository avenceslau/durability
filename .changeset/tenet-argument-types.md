---
'@durability/tenet': patch
---

Stop reporting callers that still send what the deployed version accepts. When a parameter accepts more than before, Tenet now compares the type of each argument with the deployed parameter, so `env.API.read({ id })` passes after `read` also accepts a slug. Arguments typed as the new form, or that Tenet can't type, are still reported.
