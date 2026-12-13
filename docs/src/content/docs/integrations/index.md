---
title: Integrations
description: Connect Durability to TanStack DB in the browser and to Vite at build time.
---

Durability's primitives run inside your Durable Objects. These companion packages connect them to the tools around your Worker:

| Integration                               | Package                       | Use it to…                                                                                               |
| ----------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------- |
| [TanStack DB](/integrations/tanstack-db/) | `@durability/tanstack-db`     | Keep TanStack DB collections in sync with a `DurabilitySocket`, with optimistic mutations over typed RPC |
| [Vite plugin](/integrations/vite/)        | `@durability/transforms/vite` | Add `.with(...)` transforms to every Wrangler binding and wire `DurabilityRouting` and semaphore clients |

Each page shows when to use the integration and a working setup. The complete API lives in the generated [TanStack DB](/reference/tanstack-db/) and [RPC transforms](/reference/transforms/) references.
