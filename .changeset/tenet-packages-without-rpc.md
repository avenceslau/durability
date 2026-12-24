---
'@durability/tenet': patch
---

Stop a workspace check from failing because of parts of the workspace without RPC classes: directories that no workspace pattern can match, Workers that only serve static assets, and `fetch()` calls to a Worker without an entrypoint class. Recognize static Cloudflare Vite sites without an explicit assets directory and check RPC methods when the plugin sets a literal TypeScript entry point.
