# @durability/effect

Effect v4 (`effect@^4.0.0`) adapters for every Durability primitive on Cloudflare Durable Objects and browser WebSocket clients.

## Install

```sh
npm install @durability/effect durability effect
```

`@durability/effect` targets **Effect v4** (`effect@^4.0.0`) only.

## Entry points

| Import                                      | Exports                                                                                                                                   | Environment                                    |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `@durability/effect`                        | `Scheduler`, `Operations`, `Alarms`, `Socket`, `Fanout`, `Log`, `AttemptRunner`, `DurabilityError`, `RoutingLoad`, `event`, `maxLogBytes` | Durable Objects / Workers                      |
| `@durability/effect/socket`                 | `Socket` APIs (`make`, `event`, types)                                                                                                    | Durable Objects / Workers                      |
| `@durability/effect/client`                 | `SocketClient`, `SocketClientError` (+ reason classes), `logging`, protocol types                                                         | Browser / Worker / Node (no DO/server imports) |
| `@durability/effect/routing`                | `Routing` (`client`, `fromStub`), `RoutingLoad`                                                                                           | Workers                                        |
| `@durability/effect/experimental`           | `Tracker`, `Outbox`, `Topology` (`make`, `client`), `Schedule`                                                                            | Durable Objects / Workers                      |
| `@durability/effect/experimental/semaphore` | `Semaphore` (`make`, `client`, `fromStub`), `SemaphoreQueue`                                                                              | Durable Objects / Workers                      |

Every handle exposes `.raw` for migrations, caller transforms, or direct Promise/RPC interop.

## Core concepts

- **`Scheduler`** — an Effect `Context.Service` wrapping a Durable Object's shared `DurabilityScheduler`. Build it once per Durable Object instance with `Scheduler.layer(this.ctx, options?)`.
- **`Operations.make(config)`** — wraps `Durability` identified operations. Handler and lifecycle service requirements are inferred from the handler map and captured from the constructing `Layer`.
- **`Alarms.make(config)`** & **`Alarms.every(periods, run, options?)`** — wraps `DurabilityAlarms` named and recurring alarms. Accepts scalar periods (`'30 seconds'`, `Duration.minutes(5)`, millisecond numbers, or jitter thunks) or activity-level maps (`{ active: '5 seconds', idle: '1 minute' }`), and `number | Date | DateTime.Utc` scheduling timestamps.
- **`Fanout.make(config)`** — wraps `DurabilityFanout` with Effect `deliver`/`storage` targets, Effect `dlq`, `memoize`, and `ack` / `retry(delay?)` / `deadLetter` settlement Effects. Pass `body: Fanout.body<MyBody>()` to fix `Body` while inferring target services.
- **`Log.make(config)`** — wraps `DurabilityLog` with Effect `cold.write`/`cold.read` and `leases.onPoison`. Pass `body: Log.body<MyRecord>()` to fix `Body` while inferring callback services.
- **`Socket.make(ctx, config)`** — wraps `DurabilitySocket` for hibernatable WebSockets with Effect inbound handlers and Effect `metadata`. Preserves `[socketMessageMaps]` so `@durability/effect/client`, `durability/client`, and `@durability/tanstack-db` connect with full type safety.
- **`AttemptRunner`** — a `Context.Reference` wrapping each callback boundary (`(info, effect, context, options) => Promise<Exit>`), allowing frameworks to attach per-attempt isolation scopes (such as Sentry) or request-scoped services.
- **`DurabilityError`** — a `Schema.TaggedError` wrapping rejected or synchronously thrown native Durability API calls, carrying `method`, `cause`, and `isRetryable`.

## Usage in a Durable Object

Compose `Scheduler.layer(this.ctx)` and your capabilities into one `ManagedRuntime` per Durable Object instance. Because Effect layers are lazy, compose every capability whose due work should run during `alarm()` into the runtime built for `alarm()`.

```ts
import { DurableObject } from 'cloudflare:workers';
import { RetryAfterError } from 'durability';
import {
  Context,
  DateTime,
  Effect,
  Layer,
  ManagedRuntime,
  Schema,
} from 'effect';
import { Alarms, Operations, Scheduler } from '@durability/effect';

interface Env {
  readonly BILLING_URL: string;
}

class InvalidOrderError extends Schema.TaggedError<InvalidOrderError>()(
  'InvalidOrderError',
  { orderId: Schema.String }
) {
  get isRetryable(): boolean {
    return false;
  }
}

class Billing extends Context.Service<
  Billing,
  {
    readonly charge: (
      orderId: string
    ) => Effect.Effect<string, InvalidOrderError | RetryAfterError>;
  }
>()('app/Billing') {
  static readonly layer = (env: Env) =>
    Layer.succeed(
      Billing,
      Billing.of({
        charge: (orderId) =>
          Effect.succeed(`${env.BILLING_URL}/charges/${orderId}`),
      })
    );
}

const makeOps = () =>
  Operations.make({
    handlers: {
      charge: (
        call: Operations.EffectDurableCall<{ readonly orderId: string }>
      ) =>
        Effect.gen(function* () {
          const billing = yield* Billing;
          return yield* call.memoize(
            'charge',
            billing.charge(call.payload.orderId)
          );
        }),
    },
  });

const makeAlarms = () =>
  Alarms.make({
    handlers: {
      sweep: Alarms.every('5 minutes', () => Effect.logInfo('sweeping')),
    },
  });

class Capabilities extends Context.Service<
  Capabilities,
  {
    readonly scheduler: Scheduler.SchedulerService;
    readonly ops: Effect.Success<ReturnType<typeof makeOps>>;
    readonly alarms: Effect.Success<ReturnType<typeof makeAlarms>>;
  }
>()('app/Capabilities') {}

export class OrderObject extends DurableObject<Env> {
  readonly #runtime: ManagedRuntime.ManagedRuntime<Capabilities, never>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    const base = Layer.mergeAll(Scheduler.layer(ctx), Billing.layer(env));

    const capabilities = Layer.effect(
      Capabilities,
      Effect.gen(function* () {
        const scheduler = yield* Scheduler.Scheduler;
        const ops = yield* makeOps();
        const alarms = yield* makeAlarms();
        return Capabilities.of({ scheduler, ops, alarms });
      })
    ).pipe(Layer.provide(base));

    this.#runtime = ManagedRuntime.make(capabilities);
  }

  override alarm(info?: AlarmInvocationInfo): Promise<void> {
    return this.#runtime.runPromise(
      Capabilities.use(({ scheduler }) => scheduler.alarm(info))
    );
  }

  enqueueCharge(orderId: string): Promise<void> {
    return this.#runtime.runPromise(
      Capabilities.use(({ ops }) =>
        ops.charge({ id: `charge:${orderId}`, payload: { orderId } })
      )
    );
  }

  scheduleSweep(at: DateTime.Utc): Promise<void> {
    return this.#runtime.runPromise(
      Capabilities.use(({ alarms }) => alarms.sweep(at))
    );
  }
}
```

## Interruption, retries, and memoization

- **Fresh scope and root span per attempt**: Construction-time `Scope` and `Tracer.ParentSpan` are stripped when capturing services. Each callback runs inside a fresh `Effect.scoped` boundary and a root tracing span (`durability.<kind>.<name>`), so `Effect.acquireRelease` resources are cleaned up automatically per invocation.
- **`AbortSignal` to fiber interruption**: When an operation, alarm, or scheduled run (`Schedule.make`) times out, is cancelled, or is purged, its running Effect fiber is interrupted via `Effect.runPromiseExitWith(context)(effect, { signal })`. Forward the fiber's signal inside `Effect.tryPromise({ try: (signal) => fetch(url, { signal }), catch: ... })` so cancellation reaches in-flight I/O.
- **Retry classification**:
  - `NonRetryableError` and `RetryAfterError` from `durability` pass through unchanged.
  - For operations and alarms, any Effect failure with `isRetryable === false` (matching Effect v4's `SqlError`/`AiError` convention) is mapped to `NonRetryableError`, preserving `name`, `message`, and `cause`.
  - Other typed failures and defects propagate to Durability's retry policy.
- **Effectful `memoize`**: `call.memoize(key, effect)` (on `Operations`, `Alarms`, and `Fanout` messages) captures services at the call site, persists JSON-serializable successes for later attempts, and restores exact `Cause` on failure, defect, or interruption without persisting failed results. Upstream returns the JSON round-tripped value even on the first call, so non-JSON prototypes such as `Date` or class instances are not preserved. Avoid running concurrent `memoize` calls with the same key (`Effect.all({ concurrency })`), which Durability rejects.

## WebSockets (`@durability/effect/socket` and `@durability/effect/client`)

Server side (`Socket.make`): use `Schema.toStandardSchemaV1(...)` for Effect Schemas on `inbound` handlers. Clients infer the Schema's `Encoded` type for wire inputs while server handlers receive the decoded `Type`.

```ts
import { Effect, Schema } from 'effect';
import { Socket, event } from '@durability/effect';

const makeSocket = (ctx: DurableObjectState) =>
  Socket.make(ctx, {
    metadata: (request) =>
      Effect.succeed(request.headers.get('x-user') ?? 'anonymous'),
    inbound: {
      echo: {
        input: Schema.toStandardSchemaV1(
          Schema.Struct({ text: Schema.String })
        ),
        handle: (input, call: Socket.SocketCall<string>) =>
          Effect.succeed(`${call.metadata}:${input.text}`),
      },
    },
    outbound: {
      note: event<{ readonly text: string }>(),
    },
  });
```

Browser / client side (`@durability/effect/client`, zero DO/server imports): `connect(id)` returns a `Scope`-managed connection that closes automatically on scope finalization, `rpc` returns `Effect<Output, SocketClientError>` (narrowable with `Effect.catchReason`), and `events(...names)` yields one ordered `Stream` of `'Event'` and `'Resync'` items:

```ts
import { Effect, Stream } from 'effect';
import { SocketClient } from '@durability/effect/client';
import type { RoomObject } from './room';

const client = SocketClient.make<RoomObject['socket']>({
  url: (id) => `wss://example.com/rooms/${id}`,
});

const program = Effect.scoped(
  Effect.gen(function* () {
    const conn = yield* client.connect('room-1');

    const reply = yield* conn.rpc
      .echo({ text: 'hello' })
      .pipe(
        Effect.catchReason('SocketClientError', 'Timeout', () =>
          Effect.succeed('timed out')
        )
      );

    yield* Stream.runForEach(conn.events('note'), (item) =>
      item._tag === 'Resync'
        ? Effect.logInfo('reload snapshot')
        : Effect.logInfo(item.payload.text)
    );

    return reply;
  })
);
```

## Routing (`@durability/effect/routing`)

`Routing.client(config)` creates a persistent shard-routing client whose `push(input, context?)` returns `Effect<EnqueueResult<Value>, DurabilityError>`, keeping `EnqueueResult` in the success channel so definite rejections carrying `load` remain distinct from transport failures. Attach caller transforms through `Routing.fromStub(router.raw.with(...))`.

## Experimental primitives (`@durability/effect/experimental` and `./experimental/semaphore`)

Experimental entry points match `durability/experimental` and `durability/experimental/semaphore` and carry the same stability caveat. Because `effect` also exports `Schedule` and `Semaphore`, alias one when importing both in the same file:

- **`Tracker.make({ sources })`** — tracks Effect `Operations`, Effect `Alarms`, raw `Durability` / `DurabilityAlarms`, raw `TrackedSource`, and branded `Tracker.source({ results?, get, list, watch? })` Effect sources, returning Effect handles with `get` and `wait(timeout: Duration.Input)`.
- **`Outbox.make(config)`** — keyed latest-state publication with Effect `publish` and `entry.retry(delay?: Duration.Input)`.
- **`Topology.make(config)` & `Topology.client(config)`** — Effectful publisher/state delivery and cached topology reader (`meta: Topology.meta<MyMeta>()` fixes `Meta` while inferring services; `update(group, next)` keeps `next` synchronous for SQLite transaction atomicity).
- **`Schedule.make(config)`** — Effectful `run` (with `run.signal` wired to fiber interruption on `runTimeoutMs`) and `onOutcome`; `nextOccurrence` stays synchronous.
- **`Semaphore.make(config)` / `Semaphore.client(config)` / `SemaphoreQueue.make(config)`** — distributed concurrency holder and admission queue; pass `Semaphore.client(...)` (or `Semaphore.fromStub(...)`) directly as `SemaphoreQueue.make({ server })`.

## Customizing attempt execution (`AttemptRunner`)

Provide a custom `AttemptRunner` in the constructing layer when integrating with telemetry or error-reporting libraries that need per-attempt AsyncLocalStorage isolation scopes:

```ts
import { Effect, Layer } from 'effect';
import { AttemptRunner } from '@durability/effect';

const SentryRunnerLayer = Layer.succeed(AttemptRunner, {
  run: (_info, effect, context, options) =>
    Sentry.withIsolationScope(() =>
      Effect.runPromiseExitWith(context)(effect, options)
    ),
});
```
