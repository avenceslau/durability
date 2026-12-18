---
'@durability/lint': minor
---

Add `no-wait-until-in-durable-object`, which rejects `ctx.waitUntil()` and `state.waitUntil()` in Durable Object classes, directly or through a called function. In a Durable Object, `waitUntil()` only delays hibernation and eviction for up to 15 minutes; the work is lost if the object is evicted or reset first, so await it or finish it from an alarm instead.
