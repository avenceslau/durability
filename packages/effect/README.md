# @durability/effect

Effect v4 adapters for `Durability`, `DurabilityAlarms`, `DurabilityScheduler`, and `DurabilitySocket` on Cloudflare Durable Objects.

## Install

```sh
npm install @durability/effect durability effect
```

`@durability/effect` targets **Effect v4** (`effect@^4.0.0`) only.

## Core concepts

- **`Scheduler`** — an Effect `Context.Service` wrapping a Durable Object's shared `DurabilityScheduler`. Build it once per Durable Object instance with `Scheduler.layer(this.ctx, options?)`.
- **`Operations.make(config)`** — wraps `Durability` identified operations. Handler and lifecycle service requirements are inferred automatically from the handler map and captured from the constructing `Layer`.
- **`Alarms.make(config)`** & **`Alarms.every(periods, run, options?)`** — wraps `DurabilityAlarms` named and recurring alarms. Accepts scalar periods (`'30 seconds'`, `Duration.minutes(5)`, millisecond numbers, or jitter thunks) or activity-level maps (`{ active: '5 seconds', idle: '1 minute' }`), and `number | Date | DateTime.Utc` scheduling timestamps.
- **`Socket.make(ctx, config)`** — wraps `DurabilitySocket` for hibernatable WebSockets with Effect inbound handlers and Effect `metadata`. Preserves `[socketMessageMaps]` so `durability/client` and `@durability/tanstack-db` connect with full type safety.
- **`AttemptRunner`** — a `Context.Reference` wrapping each attempt boundary (`(info, effect, context, options) => Promise<Exit>`), allowing frameworks to attach per-attempt isolation scopes (such as Sentry) or request-scoped services.
- **`DurabilityError`** — a `Schema.TaggedError` wrapping rejected or synchronously thrown native Durability API calls, carrying `method`, `cause`, and `isRetryable`.

## Usage in a Durable Object

Compose `Scheduler.layer(this.ctx)` and your `Operations`/`Alarms` handles into one `ManagedRuntime` per Durable Object instance. Because Effect layers are lazy, compose every capability whose due work should run during `alarm()` into the runtime built for `alarm()`.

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

- **Fresh scope and root span per attempt**: Construction-time `Scope` and `Tracer.ParentSpan` are stripped when capturing services. Each attempt runs inside a fresh `Effect.scoped` boundary and a root tracing span (`durability.<kind>.<name>`), so `Effect.acquireRelease` resources are cleaned up automatically per attempt.
- **`AbortSignal` to fiber interruption**: When an operation or alarm times out, is cancelled, or is purged, its running Effect fiber is interrupted via `Effect.runPromiseExitWith(context)(effect, { signal })`. Forward the fiber's signal inside `Effect.tryPromise({ try: (signal) => fetch(url, { signal }), catch: ... })` so cancellation reaches in-flight I/O.
- **Retry classification**:
  - `NonRetryableError` and `RetryAfterError` from `durability` pass through unchanged.
  - For operations and alarms, any Effect failure with `isRetryable === false` (matching Effect v4's `SqlError`/`AiError` convention) is mapped to `NonRetryableError`, preserving `name`, `message`, and `cause`.
  - Other typed failures and defects propagate to Durability's retry policy.
- **Effectful `memoize`**: `call.memoize(key, effect)` captures services at the call site, persists JSON-serializable successes for later attempts of the same operation or alarm occurrence, and restores exact `Cause` on failure, defect, or interruption without persisting failed results. Upstream returns the JSON round-tripped value even on the first call, so non-JSON prototypes such as `Date` or class instances are not preserved. Avoid running concurrent `memoize` calls with the same key (`Effect.all({ concurrency })`), which Durability rejects.

## WebSockets with `Socket.make`

Use `Schema.toStandardSchemaV1(...)` for Effect Schemas on `inbound` handlers. Clients connecting with `durability/client` infer the Schema's `Encoded` type for wire inputs while server handlers receive the decoded `Type`. Return JSON-shaped values from inbound handlers so client types match wire values.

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

Outbound event methods (`socket.note({ text })`) return `Effect.Effect<void, DurabilityError>`. Use `socket.raw` when delegating directly from synchronous or Promise Durable Object methods.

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
