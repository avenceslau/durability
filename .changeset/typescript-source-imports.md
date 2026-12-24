---
'durability': patch
'@durability/transforms': patch
'@durability/tenet': patch
---

Use explicit TypeScript paths for local imports and rewrite them to JavaScript when building the published packages. Tenet now runs its embedded configuration loader as TypeScript. Public package imports are unchanged.
