# @durability/transforms

## 0.7.4

### Patch Changes

- 8bfd5d7: Use explicit TypeScript paths for local imports and rewrite them to JavaScript when building the published packages. Tenet now runs its embedded configuration loader as TypeScript. Public package imports are unchanged.

## 0.7.3

### Patch Changes

- 8c1036d: Normalize omitted optional configuration fields, callbacks, and internal helper arguments to explicit `null` after option resolution without changing public option types or runtime behavior.
- 161eb28: Use explicit `null` for missing internal values across private fields and internal helpers while keeping public types, option defaults, and runtime contracts unchanged.

## 0.7.2

### Patch Changes

- 8c2a587: Enable resumable uploads on all R2 bindings in the entry Worker or select individual buckets by name. Configure `doTransforms({ bindings: [r2Uploads] })` with `r2Uploads` from `durability/r2/upload/vite`, then use `env.ARTIFACTS.uploads.get(uploadId)` without manually wiring an uploader namespace. The transforms integration generates independent SQLite coordinators per binding, preserves existing resources and migration history, and infers the extended binding types. Include `BindingTransform` descriptions and `extendBinding` for application-defined extensions, with a build-your-own example.

  Include the browser-safe `uploadFile` client from `durability/r2/upload/client`, shared transport types, configurable concurrency capped by the server, fresh-stream retries, resume progress, cancellation, and explicit completion. Persist part acknowledgements, reconcile uncertain R2 completion, and expire abandoned uploads without exposing bucket credentials or URLs.

## 0.7.1

### Patch Changes

- 4fb11d3: Add `durableTier` to `@durability/transforms/cache`, which caches planned methods with `durable` windows in the storage of the Durable Object making the calls, so cached results survive its eviction.
- 8849a8b: Add `memoryTier` to `@durability/transforms/cache`, which caches planned methods in the caller's isolate with their own `memory` windows. Cache tiers now pass results to each other with the time the target returned them, so a tier judges the age of what the tiers behind it answered with. Plan windows are now per tier: `location` is optional, and only methods with `location` windows go through the Workers cache.
- 39d97fa: Add experimental `@durability/transforms/cache`, which answers planned Durable Object methods through the Workers cache. `cachePlan<Target>()(...)` declares the cached methods and their fresh and stale windows, `serveCached` answers cached calls from an entrypoint with the cache enabled, and the `workerCacheTier` caller transform sends calls through that entrypoint and falls back to RPC when it fails. The Vite plugin's new `cacheEntrypoints` option generates the entrypoint for every plan in the main module and checks that Wrangler enables the cache for it.

## 0.7.0

### Minor Changes

- 2c7f65e: Narrow `TransformContext` from `Record<string, unknown>` to `Record<string, TransformContextValue>`. A non-empty context reaches the callee through `setContext` over Cloudflare RPC, so its values must survive structured cloning; the type now says so. `TransformContextValue`, newly exported, covers primitives (including `undefined` and `bigint`), `Date`, `RegExp`, `Error`, `ArrayBuffer` and typed-array views, and arrays, `Map`s, `Set`s, and plain objects of those values.

  Contexts of strings, numbers, and other plain data compile unchanged. A context type with a field outside that set, such as a function or a class instance, no longer satisfies `defineTransform<Target, Context>()`. To migrate, send serializable data instead, for example an ID the callee resolves to the object. Nested object types inside a context must, like the context itself, be `type` aliases rather than interfaces.

- 2c7f65e: Type `createRestorableStubFactory`'s arguments. The namespace is now `RestorableNamespace | undefined`, newly exported, which every Durable Object namespace binding satisfies, and the method is `'get' | 'getByName'`, the two calls the Vite plugin rewrites. Passing an `unknown` value or another method name no longer type-checks; pass the namespace binding itself. Runtime behaviour is unchanged: a missing namespace or method still returns `undefined`.

## 0.6.2

### Patch Changes

- 661d392: Fix `super.method()` from a transformed override recursing until the stack overflowed. Each method wrapper installed by `applyTransforms` now starts dispatch at the prototype it was installed on, so the super call runs the base class's transforms once around the base method and returns.
- 661d392: Fix the Vite plugin failing on `.ts`, `.mts`, and `.cts` files that use `<T>value` type assertions. Every module was parsed with JSX enabled, which rejects that syntax and broke `vite build` once any binding was configured; JSX is now enabled only for `.tsx`, `.jsx`, and JavaScript modules, and bindings reached through an angle-bracket assertion such as `(<Env>env).MY_BINDING` are wrapped like any other access.

## 0.6.1

### Patch Changes

- 7ee249e: Remove the unused `jsonc-parser` dependency. Nothing in the package imported it, so installs are smaller and behavior is unchanged.

## 0.6.0

### Minor Changes

- 9a21161: Caller transforms defined for a Durable Object class receive the addressed object's ID as `actorId`, so callers can log or tag every actor they call. Such transforms can only be attached to Durable Object stubs.

## 0.5.0

### Minor Changes

- 5df85e6: The Vite plugin injects `exportName` for `DurabilitySemaphore.client({ target })` from `durability/experimental/semaphore`, alongside `DurabilityRouting.client()`.

## 0.4.0

### Minor Changes

- 04943a3: Add the `restoreBrokenStubs` Vite plugin option and `createRestorableStubFactory`, which replace a Durable Object stub after a call through it throws so later calls and `retry` attempts use a fresh stub.
- 24d0f4a: Wrap every object binding in the Vite plugin, including KV, R2, Workflows, and queues, so caller transforms apply to any binding call. Stubs without transforms now pass calls through unchanged, preserving synchronous methods and RPC promise pipelining, and transformed calls support pipelined member access. Transforms that keep the result type preserve overloaded method signatures.

## 0.3.0

### Minor Changes

- c7d09c2: Add composable routing and fanout capabilities for application-owned Durable Objects, rather than a queue factory or generated shard/consumer classes. `DurabilityFanout` atomically accepts batches with frozen static target IDs and independently delivers to consumer or storage targets on SQLite and KV backends. Acceptance results include rolling in-memory ingress/egress completion counts, durations, in-flight work, and durable backlog. Per-target settlement supports ack, millisecond retry, durable dead-letter intent, and target-specific redrive. Storage destinations are plain write functions, so archives and dead letters share one `StoredMessage` envelope and ship no storage interface or adapter: applications write to R2, DO storage, or anything else in a callback, and own reading entries back, retention filtering, and lifecycle rules for redrive.

  `DurabilityRouting` supplies DO-side telemetry and a client with adaptive or user-supplied sharding, location hints, caller context, and the actual transforms `.with(transform, options)` API. Routing invokes one chosen application RPC per push and leaves retry/shard decisions to the caller. The Vite plugin injects routing target export names from application classes validated against Wrangler; lint recognizes fanout alarm delegation. Include typechecked examples composing the capabilities without queue sugar.

## 0.2.0

### Minor Changes

- 0999d54: Extract the durability packages into a dedicated monorepo and add named alarm support.
