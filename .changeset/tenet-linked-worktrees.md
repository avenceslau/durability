---
'@durability/tenet': patch
---

Fix `tenet check` failing when another linked worktree has already cached the same commit. Linked worktrees now share the cached baseline, which is locked while a check uses it, and cached checks no longer leave a `tenet-<sha>` branch behind.
