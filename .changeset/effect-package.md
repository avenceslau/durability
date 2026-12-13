---
'@durability/effect': minor
---

Add `@durability/effect`, Effect v4 (`effect@^4.0.0`) adapters for every Durability primitive:

- `@durability/effect`: `Scheduler`, `Operations`, `Alarms` (including `every()`), `Socket`, `Fanout`, `Log`, `AttemptRunner`, and `DurabilityError`, whose `reason` (`DuplicateCall`, `LogTruncated`, `LogLease`, `TopologyUnavailable`, and others) narrows with `Effect.catchReason`. `Log` adds `stream` and `withLease`. Lookups that can find nothing return `Option`. Timestamps accept `DateTime.DateTime`.
- `@durability/effect/socket`: `Socket.make` validates inbound input with an Effect `Schema` or any Standard Schema. A `Schema.TaggedError` failure reaches clients under its `_tag`.
- `@durability/effect/client`: a browser-safe `SocketClient` written in Effect, with `Duration.Input` timeouts, a `Schedule` for reconnects, Effect middleware through `client.with(...)`, `SocketClient.logging`, interruptible RPC calls, ordered `Stream` events with resync notices, and `SocketClientError` reasons.
- `@durability/effect/routing`: `Routing.client`, `Routing.fromStub`, `RoutingLoad`, and `.with(transform)` for caller transforms.
- `@durability/effect/experimental`: `Tracker` (with `stream` and `streamRecords`), `Outbox` (with `Outbox.value<T>()`), `Topology` (`make` and `client`), and `Schedule`.
- `@durability/effect/experimental/semaphore`: `Semaphore` (`make`, `client`, `fromStub`, and `.with(transform)`) and `SemaphoreQueue` (with `SemaphoreQueue.body<T>()`).
