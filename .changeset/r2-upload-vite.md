---
'durability': minor
'@durability/transforms': patch
---

Add the `durability/r2/upload/vite` integration for generating an upload export, R2 binding, and SQLite Durable Object declaration through Cloudflare's Vite plugin. Keep the existing application configuration unchanged and reject conflicting bindings or unsafe legacy migration changes. Infer the transforms plugin's Wrangler configuration type from the reader API so it can typecheck alongside newer Cloudflare Vite tooling.
