---
'@durability/tenet': patch
---

Check Workers for RPC changes when `cloudflare.config.ts` omits the entry point and the Cloudflare Vite plugin supplies `config.entrypoint`. Tenet previously skipped these Workers as static sites.
