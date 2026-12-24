---
'@durability/tenet': patch
---

Add an opt-in `--migrations` flag to `tenet check` and `tenet --base --head`. It reads the SQLite migrations an application passes to Durability's `migrate()` and `DurabilityScheduler.define()`, and those of the built-in primitives it uses. It then replays base → head → base → head on empty in-memory databases. It reports migrations that change after they shipped, scripts that fail and rollbacks that the base version refuses. Migrations it can't read exit 2.

**Nothing breaks:** checks without the flag are unchanged.
