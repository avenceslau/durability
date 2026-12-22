---
'durability': patch
---

Add experimental `durability/experimental/workflows` and `durability/experimental/workflows/client` entry points for streaming explicitly projected Cloudflare Workflow events over SSE. The app owns creation and authorization, and stopping observation does not terminate the instance. Local development needs `WorkflowInstance.subscribe()`, available from Wrangler 4.132.0.

**Nothing breaks:** both entry points are new.
