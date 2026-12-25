---
'@durability/tenet': patch
---

Speed up repeated `tenet check` runs by reusing declarations from unchanged baseline files. Tenet still resolves types, checks callers and runs requested migration checks on every comparison. `--no-cache` bypasses reuse.
