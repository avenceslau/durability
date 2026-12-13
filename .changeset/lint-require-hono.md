---
'@durability/lint': minor
---

Add `durability/require-hono` (`error`) to the opt-in `opinionated-cf` category and preset to require Worker HTTP entrypoints to route inbound `fetch` requests through Hono while excluding Durable Objects, outbound `fetch` calls, RPC-only Workers, non-HTTP handlers, and non-entrypoint helpers and tests.
