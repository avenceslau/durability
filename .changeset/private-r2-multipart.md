---
'durability': patch
'@durability/transforms': patch
---

Add `durability/r2-multipart`, a SQLite-backed Durable Object for resumable uploads to private R2 through native RPC. Persist part acknowledgements, reconcile uncertain completion, and abort expired uploads without exposing bucket credentials or URLs. Include the browser-safe `durability/r2-multipart/client` entrypoint with shared transport types, configurable concurrency capped by the server's advertised limit, retryable fresh part streams, resume progress, cancellation, and explicit completion.

Add the `durability/r2/upload/vite` integration for generating an upload export, R2 binding, and SQLite Durable Object declaration through Cloudflare's Vite plugin. Keep the existing application configuration unchanged and reject conflicting bindings or unsafe legacy migration changes. Infer the transforms plugin's Wrangler configuration type from the reader API so it can typecheck alongside newer Cloudflare Vite tooling.
