# @durability/effect

Effect v4 (`effect@^4.0.0`) adapters for every Durability primitive on Cloudflare Durable Objects and browser WebSocket clients.

## Install

```sh
npm install @durability/effect durability effect
```

`@durability/effect` targets **Effect v4** (`effect@^4.0.0`) only.

## Entry points

| Import                                      | Exports                                                                                                                                                      | Environment                                    |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------- |
| `@durability/effect`                        | `Scheduler`, `Operations`, `Alarms`, `Socket`, `Fanout`, `Log`, `AttemptRunner`, `DurabilityError` (+ reason classes), `RoutingLoad`, `event`, `maxLogBytes` | Durable Objects / Workers                      |
| `@durability/effect/socket`                 | `Socket` APIs (`make`, `event`, types)                                                                                                                       | Durable Objects / Workers                      |
| `@durability/effect/client`                 | `SocketClient` (`make`, `logging`, `defaultReconnectSchedule`), `SocketClientError` (+ reason classes), protocol types                                       | Browser / Worker / Node (no DO/server imports) |
| `@durability/effect/routing`                | `Routing` (`client`, `fromStub`), `RoutingLoad`                                                                                                              | Workers                                        |
| `@durability/effect/experimental`           | `Tracker`, `Outbox`, `Topology` (`make`, `client`), `Schedule`                                                                                               | Durable Objects / Workers                      |
| `@durability/effect/experimental/semaphore` | `Semaphore` (`make`, `client`, `fromStub`), `SemaphoreQueue`                                                                                                 | Durable Objects / Workers                      |

Every Durable Object-side handle exposes `.raw` for migrations or direct Promise/RPC interop. `SocketClient` is implemented in Effect and has no `.raw`.

## Core concepts

- **`Scheduler`** — an Effect `Context.Service` wrapping a Durable Object's shared `DurabilityScheduler`. Build it once per Durable Object instance with `Scheduler.layer(this.ctx, options?)`.
- **`Operations.make(config)`** — wraps `Durability` identified operations. Handler and lifecycle service requirements are inferred from the handler map and captured from the constructing `Layer`.
- **`Alarms.make(config)`** & **`Alarms.every(periods, run, options?)`** — wraps `DurabilityAlarms` named and recurring alarms. Accepts scalar periods (`'30 seconds'`, `Duration.minutes(5)`, millisecond numbers, or jitter thunks) or activity-level maps (`{ active: '5 seconds', idle: '1 minute' }`). Scheduling and `purgeBefore` take a `TimestampInput`: `number | Date | DateTime.DateTime` (`Utc` or `Zoned`).
- **`Fanout.make(config)`** — wraps `DurabilityFanout` with Effect `deliver`/`storage` targets, Effect `dlq`, `memoize`, and `ack` / `retry(delay?)` / `deadLetter` settlement Effects. Pass `body: Fanout.body<MyBody>()` to fix `Body` while inferring target services.
- **`Log.make(config)`** — wraps `DurabilityLog` with Effect `cold.write`/`cold.read` and `leases.onPoison`. Pass `body: Log.body<MyRecord>()` to fix `Body` while inferring callback services. See [Logs](#logs).
- **`Socket.make(ctx, config)`** — wraps `DurabilitySocket` for hibernatable WebSockets with Effect inbound handlers and Effect `metadata`. Preserves `[socketMessageMaps]` so `@durability/effect/client`, `durability/client`, and `@durability/tanstack-db` connect with full type safety.
- **`AttemptRunner`** — a `Context.Reference` wrapping each callback boundary (`(info, effect, context, options) => Promise<Exit>`), allowing frameworks to attach per-attempt isolation scopes (such as Sentry) or request-scoped services.
- **`DurabilityError`** — the failure of every rejected or synchronously thrown Durability API call. See [Errors](#errors).

Lookups that can find nothing return `Option.Option`: `Log.cursor`, `Log.lease`, `Tracker.get`, `Topology.snapshot`, `Schedule.get`, and `SemaphoreQueue.status`. Convert with `Option.getOrUndefined` before returning a value over Durable Object RPC.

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

## Errors

`DurabilityError` carries `method`, the original thrown value as `cause`, `isRetryable`, and a `reason` you narrow with `Effect.catchReason`:

| Reason                | Raised when                                                                                  |
| --------------------- | -------------------------------------------------------------------------------------------- |
| `DuplicateCall`       | An operation ID is reused for a different operation                                          |
| `DuplicatePayload`    | An operation ID is reused with a different payload                                           |
| `MemoLimit`           | Memoization exceeds its key count or result size limits                                      |
| `MemoSerialization`   | A memoized result is not JSON-serializable                                                   |
| `LogAppend`           | A log call is rejected before it changes state, such as an empty append or an invalid offset |
| `LogTruncated`        | A log read starts below the retained window; carries `requestedOffset` and `oldestOffset`    |
| `LogLease`            | A log lease being acked or nacked is no longer held                                          |
| `FanoutEnqueue`       | A fanout batch is rejected before it is durably accepted                                     |
| `FanoutSettlement`    | A fanout delivery is settled twice or through a stale stub                                   |
| `TopologyInvalid`     | A topology change or configuration is rejected                                               |
| `TopologyUnavailable` | No usable topology snapshot; carries `group` and `fallbackReason`                            |
| `Routing`             | A sharding function returns an invalid shard key                                             |
| `SemaphoreProtocol`   | A semaphore message is malformed or unexpected                                               |
| `NonRetryable`        | The cause is a `NonRetryableError` or has `isRetryable: false`                               |
| `Unknown`             | Anything else; retryable                                                                     |

```ts
const page = log
  .read({ from: 0 })
  .pipe(
    Effect.catchReason('DurabilityError', 'LogTruncated', (reason) =>
      log.read({ from: reason.oldestOffset })
    )
  );
```

## Logs

Besides `append`, `read`, `commit`, and the lease methods, `EffectLog` adds:

- **`stream(options?)`** — a `Stream` of records that reads pages from `from` until it reaches the end of the log. Without `from`, it starts at the log's oldest readable offset. A `from` below that offset fails the stream with `LogTruncated`.
- **`withLease(consumer, use, options?)`** — claims the next range and runs `use` with the lease. It acks when `use` succeeds and nacks, for redelivery, when `use` fails, dies, or is interrupted. It returns `Option.none()` without running `use` when nothing is available.

```ts
const processed = log.withLease(
  'indexer',
  (lease) =>
    Effect.forEach(lease.records, (record) => Effect.logInfo(record.offset), {
      discard: true,
    }),
  { limit: 100 }
);
```

## WebSockets (`@durability/effect/socket` and `@durability/effect/client`)

Server side (`Socket.make`): an inbound `input` is an Effect `Schema` or any Standard Schema, such as Zod. Clients send the schema's `Encoded` type and handlers receive the decoded `Type`. Inputs that fail validation reach the client as a `SocketInputError` remote error.

When a handler fails with a `Schema.TaggedError`, the client receives its `_tag` as the remote error name: `TodoNotFound` below, not `@app/TodoNotFound`. Return JSON-shaped values from handlers so client types match wire values.

```ts
import { Effect, Schema } from 'effect';
import { Socket, event } from '@durability/effect';

class TodoNotFound extends Schema.TaggedError<TodoNotFound>(
  '@app/TodoNotFound'
)('TodoNotFound', { id: Schema.String }) {}

const makeSocket = (ctx: DurableObjectState) =>
  Socket.make(ctx, {
    metadata: (request) =>
      Effect.succeed(request.headers.get('x-user') ?? 'anonymous'),
    inbound: {
      echo: {
        input: Schema.Struct({ text: Schema.String }),
        handle: (input, call: Socket.SocketCall<string>) =>
          Effect.succeed(`${call.metadata}:${input.text}`),
      },
      findTodo: {
        input: Schema.Struct({ id: Schema.String }),
        handle: ({ id }) => Effect.fail(new TodoNotFound({ id })),
      },
    },
    outbound: {
      note: event<{ readonly text: string }>(),
    },
  });
```

Client side (`@durability/effect/client`, no Durable Object or server imports). `SocketClient.make(config)` takes:

| Option              | Default                                 | Description                                                        |
| ------------------- | --------------------------------------- | ------------------------------------------------------------------ |
| `url`               | Required                                | Builds the WebSocket URL for an object ID                          |
| `timeout`           | `'2 minutes'`                           | `Duration.Input`; fails a call with a `Timeout` reason             |
| `pingInterval`      | `'30 seconds'`                          | `Duration.Input`; a connection silent for two intervals reconnects |
| `reconnectSchedule` | `SocketClient.defaultReconnectSchedule` | An Effect `Schedule`; when it ends, the connection closes          |
| `webSocket`         | The global `WebSocket`                  | WebSocket constructor                                              |

Timeouts, pings, and reconnect delays run on the Effect `Clock`, so `TestClock` controls them in tests.

- `connect(id)` returns a connection bound to the current `Scope`. The WebSocket opens on the first call or subscription and closes with the scope or `conn.close`.
- `conn.rpc.<method>(input)` returns `Effect<Output, SocketClientError>`. Narrow failures with `Effect.catchReason('SocketClientError', reason, ...)`; reasons are `Closed`, `ConnectionLost`, `Timeout`, `Protocol`, `Remote` (with the server's `remoteName` and `detail`), and `Unknown`. Interrupting a call that has not been sent keeps it off the wire; interrupting a sent call stops waiting for its reply, but the server may still run it.
- `conn.events(...names)` is a `Stream` of `Event` and `Resync` items in wire order. `Resync` lists names whose history is not continuous, such as on first subscription or after a reconnect the server could not replay; rebuild their state from a snapshot.
- `conn.status` and `conn.statusChanges` report `connecting`, `connected`, `disconnected`, or `closed`.
- `client.with(middleware)` returns a client whose calls also run through an Effect middleware. A middleware receives `{ method, input, next }`, may require services, and is outermost when added last. `SocketClient.logging(log?)` records each call's input, output or error, and duration; by default it logs successes at Debug and failures at Error.

```ts
import { Context, Effect, Stream } from 'effect';
import { SocketClient } from '@durability/effect/client';
import type { RoomObject } from './room';

class Session extends Context.Service<Session, string>()('app/Session') {}

const client = SocketClient.make<RoomObject['socket']>({
  url: (id) => `wss://example.com/rooms/${id}`,
  timeout: '10 seconds',
})
  .with((call) =>
    Effect.gen(function* () {
      const session = yield* Session;
      yield* Effect.annotateCurrentSpan('session', session);

      return yield* call.next();
    })
  )
  .with(SocketClient.logging());

const program = Effect.scoped(
  Effect.gen(function* () {
    const conn = yield* client.connect('room-1');

    const todo = yield* conn.rpc
      .findTodo({ id: 'todo-1' })
      .pipe(
        Effect.catchReason('SocketClientError', 'Remote', (reason) =>
          Effect.logWarning(`${reason.remoteName}: ${reason.detail}`)
        )
      );

    yield* Stream.runForEach(conn.events('note'), (item) =>
      item._tag === 'Resync'
        ? Effect.logInfo('reload snapshot')
        : Effect.logInfo(item.payload.text)
    );

    return todo;
  })
).pipe(Effect.provideService(Session, 'session-1'));
```

## Routing (`@durability/effect/routing`)

`Routing.client(config)` creates a persistent shard-routing client whose `push(input, context?)` returns `Effect<EnqueueResult<Value>, DurabilityError>`, keeping `EnqueueResult` in the success channel so definite rejections carrying `load` remain distinct from transport failures. `router.with(transform, ...options)` returns a new Effect client with a caller transform from `@durability/transforms` appended, such as `router.with(timeout, 5_000)`. Transforms that change `push`'s result type are rejected at compile time; use `router.raw.with(...)` directly for those.

## Experimental primitives (`@durability/effect/experimental` and `./experimental/semaphore`)

Experimental entry points match `durability/experimental` and `durability/experimental/semaphore` and carry the same stability caveat. Because `effect` also exports `Schedule` and `Semaphore`, alias one when importing both in the same file:

- **`Tracker.make({ sources })`** — tracks Effect `Operations`, Effect `Alarms`, raw `Durability` / `DurabilityAlarms`, raw `TrackedSource`, and branded `Tracker.source({ results?, get, list, watch? })` Effect sources, returning Effect handles with `get` and `wait(timeout: Duration.Input)`. `list` and `records` return one page; `stream(query?)` and `streamRecords(query?)` return a `Stream` that follows each page's cursor.
- **`Outbox.make(config)`** — keyed latest-state publication with Effect `publish` and `entry.retry(delay?: Duration.Input)`. Pass `value: Outbox.value<MyValue>()` to fix `Value` while inferring `publish` services.
- **`Topology.make(config)` & `Topology.client(config)`** — Effectful publisher/state delivery and cached topology reader (`meta: Topology.meta<MyMeta>()` fixes `Meta` while inferring services; `update(group, next)` keeps `next` synchronous for SQLite transaction atomicity).
- **`Schedule.make(config)`** — Effectful `run` (with `run.signal` wired to fiber interruption on `runTimeoutMs`) and `onOutcome`; `nextOccurrence` stays synchronous.
- **`Semaphore.make(config)` / `Semaphore.client(config)` / `SemaphoreQueue.make(config)`** — distributed concurrency holder and admission queue; pass `Semaphore.client(...)` (or `Semaphore.fromStub(...)`) directly as `SemaphoreQueue.make({ server })`. `client.with(transform, ...options)` appends a caller transform such as `timeout`, and rejects transforms that change result types. Pass `body: SemaphoreQueue.body<MyBody>()` to fix `Body` while inferring `admit` services.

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
