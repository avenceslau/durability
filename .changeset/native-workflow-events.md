---
'durability': patch
---

Add experimental `workflowEvents()` for streaming selected Cloudflare Workflow events over SSE. Define public messages once, serve them with `.stream()`, and use `.subscribe()` with inferred browser handlers. The Vite plugin keeps the projection and its imports in the Worker build.

**Nothing breaks:** the entry points are new.
