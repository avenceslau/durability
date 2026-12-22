---
'@durability/lint': minor
---

`durability()` now enables all rules by default, including the `workflows` and `opinionated-cf` groups. Upgrading from 0.8 can surface new lint errors. `no-console-outside-step` remains a warning.

Use `durability({ all: false })` for the previous core-only default. Explicit group settings still take precedence. The standalone JSON presets are unchanged.
