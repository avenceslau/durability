---
'@durability/tenet': patch
---

Speed up workspace comparisons by sharing the bundled type checker across packages in each revision and reusing parsed Worker sources. Resolve TypeScript path aliases from the importing file so packages can use different definitions for the same alias.
