---
'durability': patch
'@durability/transforms': patch
---

Enable resumable uploads on all R2 bindings in the entry Worker or select individual buckets by name. Configure `doTransforms({ bindings: [r2Uploads] })` with `r2Uploads` from `durability/r2/upload/vite`, then use `env.ARTIFACTS.uploads.get(uploadId)` without manually wiring an uploader namespace. The transforms integration generates independent SQLite coordinators per binding, preserves existing resources and migration history, and infers the extended binding types. Include `BindingTransform` descriptions and `extendBinding` for application-defined extensions, with a build-your-own example.

Include the browser-safe `uploadFile` client from `durability/r2/upload/client`, shared transport types, configurable concurrency capped by the server, fresh-stream retries, resume progress, cancellation, and explicit completion. Persist part acknowledgements, reconcile uncertain R2 completion, and expire abandoned uploads without exposing bucket credentials or URLs.
