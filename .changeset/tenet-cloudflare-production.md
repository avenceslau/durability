---
'@durability/tenet': patch
---

Include Workers configured with `cloudflare.config.ts` and their bindings in `--env production` checks. Previously, a workspace with a matching Wrangler environment could pass even when one of these Workers removed a method its callers still used.
