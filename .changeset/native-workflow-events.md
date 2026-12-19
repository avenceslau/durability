---
'durability': patch
---

Add experimental `durability/experimental/workflows` and `durability/experimental/workflows/client` entry points for streaming explicitly projected Cloudflare Workflow events over SSE. Requires a native `WorkflowInstance.subscribe()` binding. The app owns creation and authorization; stopping observation does not terminate the instance.
