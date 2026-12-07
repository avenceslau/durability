---
'@durability/effect': minor
---

Add `@durability/effect`, providing Effect v4 (`effect@^4.0.0`) adapters across every Durability primitive and subpath:

- `@durability/effect`: `Scheduler`, `Operations`, `Alarms` (including `every()`), `Socket`, `Fanout`, `Log`, `AttemptRunner`, and `DurabilityError`
- `@durability/effect/socket`: tree-shakeable `Socket` re-export
- `@durability/effect/client`: browser-safe `SocketClient` (scoped connections, typed RPC Effects, ordered `Stream` events + resync notices) and `SocketClientError` with `Effect.catchReason` reasons
- `@durability/effect/routing`: `Routing.client`, `Routing.fromStub`, and `RoutingLoad`
- `@durability/effect/experimental`: `Tracker`, `Outbox`, `Topology` (`make` + `client`), and `Schedule`
- `@durability/effect/experimental/semaphore`: `Semaphore` (`make`, `client`, `fromStub`) and `SemaphoreQueue`
