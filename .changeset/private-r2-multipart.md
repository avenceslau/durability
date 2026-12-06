---
'durability': minor
---

Add `durability/r2-multipart`, a SQLite-backed Durable Object for resumable uploads to private R2 through native RPC. Persist part acknowledgements, reconcile uncertain completion, and abort expired uploads without exposing bucket credentials or URLs. Include the browser-safe `durability/r2-multipart/client` entrypoint with shared transport types, configurable concurrency capped by the server's advertised limit, retryable fresh part streams, resume progress, cancellation, and explicit completion.
