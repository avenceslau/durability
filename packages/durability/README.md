# Durability

Composable capabilities for application-owned Cloudflare Durable Objects:

- **`Durability`** — at-least-once operations with stable idempotency keys, retries, and result lookup.
- **`DurabilityAlarms`** — named logical alarms with retries and stable idempotency keys.
- **`DurabilityFanout`** — durable batch acceptance and independent delivery to static consumer or storage targets.
- **`DurabilityOutbox`** _(experimental, `durability/experimental`)_ — durable delivery of what is staged with the state it describes, per channel in one of two modes: the newest value of each key, republished until acknowledged, or every entry in the order staged, with its reply handed back in the commit that settles it.
- **`DurabilitySemaphore`** _(experimental, `durability/experimental/semaphore`)_ — one concurrency limit shared by many client Durable Objects, allocated in arrival-ordered rounds with cumulative claim/release accounting.
- **`DurabilityTopology`** _(experimental, `durability/experimental`)_ — membership of shard groups held by one coordinator, published to a read store and pushed to every member as the latest value of each state channel, with a read-only cached client.
- **`DurabilityMachine`** _(experimental, `durability/experimental/xstate`)_ — an [XState](https://stately.ai/docs/xstate) 6 machine run durably: one commit per event, its timers as durable rows, and invoked actors as live work in memory; its durable messages are staged in an outbox.
- **`DurabilityRouting`** — a DO-side load observer and client-side shard selector (`durability/routing`), supporting location hints and caller transforms.
- **`DurabilitySocket`** — typed WebSocket RPC and replayable event push from a Durable Object to browsers (`durability/socket`), with a dependency-free browser client (`durability/client`).
- **`DurabilityTracker`** _(experimental, `durability/experimental`)_ — lists work across capabilities and custom sources, as RPC handles that can be waited on or as plain records.
- **`workflowEvents`** _(experimental, `durability/experimental/workflows`)_ — streams a [Cloudflare Workflow](#native-cloudflare-workflow-events-experimental) instance's retained and live events from a Worker to browsers, with a typed browser subscription.

Add resumable uploads to every R2 binding in the entry Worker with `doTransforms({ bindings: [r2Uploads] })`, importing the plugin from `@durability/transforms/vite` and the description from `durability/r2/upload/vite`. Application code uses `env.ARTIFACTS.uploads.get(uploadId)`; ordinary R2 methods stay unchanged. The plugin generates an independent durable coordinator per binding, with Durability-managed SQL migrations and expiry cleanup. The browser-safe `uploadFile` client from `durability/r2/upload/client` supplies typed transport, capped concurrency, retries, resume progress, and explicit completion. See the [upload guide](https://durability.shirei.dev/primitives/r2-multipart/) and [build-your-own transform example](https://github.com/avenceslau/durability/tree/main/examples/binding-transform). Completing an upload is not publication.

Durable capabilities own their storage and migrations. Routing observations are in-memory and advisory. When an object composes durable capabilities, one `DurabilityScheduler` shares its physical alarm and concurrency pool. Low-level capabilities do not require a generated DO class or special consumer superclass; binding transforms can generate coordinator classes for higher-level capabilities.

Durability is not an event-sourcing, replay-log, or workflow-orchestration engine: [memoized](#memoize) results only last while one operation or alarm occurrence is retried, and are deleted when it settles. Operation methods return `Promise<void>` after registration commits; they do not wait for the handler result. Failed work is retried from later alarms. Only SQLite-backed Durable Object classes are supported.

## Delivery and safety contract

Durability executes work **at least once** with a stable idempotency key per operation or named alarm. "Effectively once" is a business outcome you earn by making the receiver deduplicate that key or reconcile an uncertain prior outcome; it is never an unconditional platform guarantee. Read this before copying an example that mutates an external system.

| Concern                    | Guarantee                                                                    |
| -------------------------- | ---------------------------------------------------------------------------- |
| Registration / scheduling  | Exactly once — the durable record commits atomically or not at all.          |
| Local completion record    | Deduplicated by the stable key, so retries never double-record a result.     |
| Handler delivery           | At least once — a handler may run again after a crash, timeout, or eviction. |
| External side effect       | At least once — the library cannot close a cross-system transaction.         |
| "Effectively once" outcome | Your responsibility — requires an idempotent or reconciling receiver.        |

The unavoidable window: a handler asks an external system to commit an effect, the system commits it, then the acknowledgement is lost or the object stops before the local completion record commits. Durability retries the same stable key. Pass that key (`DurableCall.id`, or an alarm handler's `idempotencyKey`) to the external system so it can collapse the duplicate. An HTTP success — or failure — is not proof of the committed outcome after a lost acknowledgement.

The stable key is the call `id` you choose (or an alarm name). Namespace it per logical operation (`resize:${imageId}`), keep it stable across retries, and never reuse one key for different payloads: an ID stays bound to its operation and payload for the life of the record. A receiver-side idempotency table turns at-least-once delivery into an effectively-once effect by keying committed effects on it:

```ts
// In the receiving Durable Object, keyed on the caller's stable id.
async chargeOnce(key: string, amountCents: number) {
  const prior = this.ctx.storage.sql
    .exec<{ result: string }>('SELECT result FROM charges WHERE key = ?', key)
    .toArray();
  if (prior.length > 0) {
    return JSON.parse(prior[0]!.result); // replay: return the first committed outcome
  }

  const result = await this.gateway.charge(amountCents);
  this.ctx.storage.sql.exec(
    'INSERT INTO charges (key, result) VALUES (?, ?)',
    key,
    JSON.stringify(result)
  );
  return result;
}
```

The sketch assumes one call per key at a time; the gateway `await` lets other requests interleave, so concurrent calls for the same key need a pending row or the gateway's own idempotency key.

When a receiver can neither deduplicate the key nor reconcile the prior outcome, do not retry the effect automatically: compensate (a saga) or require a human decision instead.

## Migrating to v3

The factory API is replaced by classes:

| v2                                                       | v3                                                                 |
| -------------------------------------------------------- | ------------------------------------------------------------------ |
| `createDurability(ctx, handlers, options)`               | `new Durability({ context: ctx, handlers, ...options })`           |
| `options.alarms` / `options.alarmMethods`                | `new DurabilityAlarms({ context: ctx, handlers, methods })`        |
| `durability.alarm.cleanup(time)`                         | `alarms.cleanup(time)`                                             |
| `migrateDurability(ctx, target)`                         | `Durability.migrate` / `DurabilityAlarms.migrate`                  |
| `durabilityMigrations`                                   | `durabilityOperationMigrations` / `durabilityNamedAlarmMigrations` |
| `purgeBefore(ts)` → `{ operations, namedAlarms, total }` | `purgeBefore(ts)` → `number` per helper                            |

Existing SQLite databases are upgraded transparently on first construction: no schema statement runs, the history table gains `capability` and `down` columns, and per-capability rows are recorded next to the combined v2 `durability_0004_generation_and_created_at` row. That row is kept so a rollback to 2.x also sees a complete history. Objects first created on 3.x with only one helper cannot be rolled back to 2.x, which expects both tables. `workers-qb` is no longer a dependency. The `alarmConcurrency` pool is now shared through a `DurabilityScheduler` when both helpers are used; standalone helpers each own a pool.

## Durable operations

```ts
import { DurableObject } from 'cloudflare:workers';
import { Durability, type DurableCall } from 'durability';

type ResizeInput = { imageId: string };

export class ImageJobs extends DurableObject<Env> {
  private readonly durability = new Durability({
    context: this.ctx,
    handlers: {
      resizeImage: async ({ id, payload }: DurableCall<ResizeInput>) =>
        this.env.IMAGES.resize(payload.imageId, { idempotencyKey: id }),
    },
    retries: { maxAttempts: 3 },
    methods: { resizeImage: { attemptTimeoutMs: 60_000 } },
  });

  resize(imageId: string) {
    return this.durability.resizeImage({
      id: `resize:${imageId}`,
      payload: { imageId },
    });
  }

  result(imageId: string) {
    return this.durability.resizeImage.getResult(`resize:${imageId}`);
  }

  alarm(info?: AlarmInvocationInfo) {
    return this.durability.alarm(info);
  }
}
```

Every handler becomes a method on the instance. Handler names that collide with instance members (`alarm`, `purgeBefore`) are rejected at construction.

### Reading results

```ts
const result = await this.durability.resizeImage.getResult(`resize:${imageId}`);

switch (result.status) {
  case 'not_found':
    break;
  case 'pending':
    console.log(result.attempt, result.nextAttemptAt, result.lastError);
    break;
  case 'failed':
    console.error(result.error.name, result.error.message);
    break;
  case 'completed':
    console.log(result.result);
    break;
}
```

The completed result type is inferred from the handler. Looking up a key that belongs to another operation throws `DuplicateDurableCallError`. Payloads and results must be JSON-serializable; as with `JSON.stringify`, `undefined` properties are dropped and `undefined` array elements become `null`.

An ID stays bound to its operation and payload. Registering it again with the same operation and the same data (object key order does not matter; array order and values do) is a no-op, which is what makes retries safe. Registering it with another operation throws `DuplicateDurableCallError`, and with a different payload `DuplicateDurablePayloadError`, instead of silently dropping the new call.

## Named alarms

```ts
import { DurableObject } from 'cloudflare:workers';
import { DurabilityAlarms } from 'durability';

export class Subscription extends DurableObject<Env> {
  private readonly alarms = new DurabilityAlarms({
    context: this.ctx,
    handlers: {
      renew: async ({ idempotencyKey, signal }) => {
        await this.env.BILLING.fetch('https://billing.internal/renew', {
          method: 'POST',
          headers: { 'Idempotency-Key': idempotencyKey },
          signal,
        });
      },
    },
    methods: { renew: { retryTimeouts: true, retries: { maxAttempts: 5 } } },
  });

  scheduleRenewal(at: number) {
    return this.alarms.renew(at);
  }

  alarm(info?: AlarmInvocationInfo) {
    return this.alarms.alarm(info);
  }
}
```

Scheduling a name again replaces its pending occurrence. If that name is already running, the current handler continues and the replacement runs afterward. Different names may run concurrently, but one name never has more than one attempt in progress in the same instance. A handler that ignores the abort of a timed-out attempt may still be running beside the next one.

Named alarms inside the scheduler's `alarmMinDelayMs` window start from an in-memory timer at their requested time. The option accepts 1 to 15 seconds and defaults to 15 seconds; the scheduler never sets the physical alarm sooner than that delay; the physical alarm remains as a durable fallback for restarts. If concurrency capacity is full when the timer fires, execution waits in the shared FIFO queue. The scheduling method resolves after persistence and never waits for the handler to finish.

Each occurrence receives a new internal generation. Its `idempotencyKey` stays stable across retries, while `attempt` records which attempt the handler is running. The ordinal advances each time an attempt is claimed and is retry context, not a unique per-handler-entry token (see [Identity and attempt numbers](#identity-and-attempt-numbers)). A successful handler removes only the occurrence it executed, so it cannot delete a replacement scheduled while it was running.

A timeout aborts the handler's `signal` and is terminal by default because the external outcome is unknown. Set `retryTimeouts: true` only when the handler's side effects use the idempotency key or reconcile their outcome before retrying. Named alarms remain at-least-once across eviction or restart.

### Recurring alarms

Wrap a handler in `every(periods, run, options?)` to make it recur. After each run, the alarm replaces its own occurrence with the next one, in the transaction that settles the run. The period comes from the object's current activity level, which the `activity` option reports:

```ts
import { DurableObject } from 'cloudflare:workers';
import { DurabilityAlarms, every } from 'durability';

type Level = 'draining' | 'active' | 'idle';

const jitter = (ms: number, spread: number) => () =>
  ms + (Math.random() - 0.5) * spread;

export class Shard extends DurableObject<Env> {
  private readonly alarms = new DurabilityAlarms({
    context: this.ctx,
    activity: (): Level => this.activityLevel(),
    handlers: {
      sweep: every({ draining: 5_000, active: 30_000 }, ({ level }) =>
        this.sweep(level === 'draining' ? 200 : 100)
      ),
      resendAcks: every({ active: 60_000 }, () => this.resendAcks(), {
        retries: { maxAttempts: 3 },
      }),
      snapshot: every(
        { '*': 3_600_000, idle: jitter(21_600_000, 3_600_000) },
        () => this.snapshot()
      ),
    },
  });

  async enqueue(work: Work) {
    this.store(work);
    await this.alarms.raiseActivity('active');
  }

  alarm(info?: AlarmInvocationInfo) {
    return this.alarms.alarm(info);
  }
}
```

- **Periods.** A period is a positive, finite number of milliseconds or a function returning one. Durability rounds the delay up to whole milliseconds before adding it to the current time, so even a fraction of a millisecond advances the deadline. `periods` is one period for every level, or periods keyed by level, where `'*'` covers levels without their own key. The level keys are checked against `activity`'s return type, and `run` receives the `level` the attempt started at.
- **Deadline limits.** The next timestamp must be a non-negative safe integer (at most `Number.MAX_SAFE_INTEGER`). If the period is invalid or the sum overflows, `raiseActivity()` rejects without committing changes. At settlement, Durability reports `durability.alarm.recurrence_failed` and stops the cadence. It deletes a successful occurrence without retrying the handler and keeps a terminal failure as a failed row. Schedule the name again to restart it after correcting the period.
- **Levels without a period.** An alarm runs only at the levels it lists a period for. An occurrence due at another level completes without calling `run` and is not scheduled again.
- **Starting and raising.** Schedule the first occurrence with the alarm's method, as for any named alarm. When state changes that `activity` will report on, `await alarms.raiseActivity('active')` moves every recurring alarm to that level's period if that is sooner, and schedules the ones that have no occurrence. It never delays an occurrence, and it leaves one that is running or waiting to retry alone; the next run reads `activity` and settles the cadence.
- **Failures.** Retries follow the alarm's policy. If the current level has a valid next deadline, the next occurrence replaces a terminal failure and only lifecycle events retain the error. Otherwise the failed row remains.
- **Replacing and cancelling.** Scheduling the name by hand replaces the pending occurrence, and the run after it continues the cadence. `cancel()` stops it: a running attempt that settles after the cancel schedules nothing. `purgeBefore` also deletes a pending occurrence created before its cutoff, which stops the alarm until it is scheduled again.

`activity` and period functions run inside storage transactions: they must be synchronous and must not throw. `options` holds the same policy as `methods.<name>`; setting both for one name throws.

## Using both in one Durable Object

A Durable Object has one physical alarm. When one object uses both helpers, create a `DurabilityScheduler` and pass it to each so they share the alarm, the storage, and the concurrency pool:

```ts
import { Durability, DurabilityAlarms, DurabilityScheduler } from 'durability';

export class ImageJobs extends DurableObject<Env> {
  private readonly scheduler = new DurabilityScheduler({
    context: this.ctx,
    alarmConcurrency: 10,
    alarmMinDelayMs: 15_000,
  });

  private readonly durability = new Durability({
    scheduler: this.scheduler,
    handlers: {
      resizeImage: async ({ payload }) =>
        this.env.IMAGES.resize(payload.imageId),
    },
  });

  private readonly alarms = new DurabilityAlarms({
    scheduler: this.scheduler,
    handlers: { cleanup: async () => this.env.IMAGES.cleanup() },
  });

  alarm(info?: AlarmInvocationInfo) {
    return this.scheduler.alarm(info);
  }
}
```

A Durable Object has one scheduler. A helper configured with `context` instead of `scheduler`, and any further `DurabilityScheduler` for the same object, joins it, so helpers never reconcile the physical alarm against only their own records. Scheduler options (`alarmConcurrency`, `alarmMinDelayMs`, `alarmHandoffMs`, and the experimental ones) can be set by whichever attaches; an option left out never conflicts, and a different value for one already set throws. The object's `alarm` method can delegate to the scheduler or to any helper's `alarm`: each runs the due work of every helper on the object.

This lets a library use durability without asking for a scheduler. It builds its helpers from the context it is given, and the application only forwards `alarm`:

```ts
// In a library
export const alerts = (ctx: DurableObjectState) => {
  const alarms = new DurabilityAlarms({
    context: ctx,
    handlers: { checkAlerts: () => runChecks(ctx) },
  });
  return {
    start: () => alarms.checkAlerts(Date.now()),
    alarm: (info?: AlarmInvocationInfo) => alarms.alarm(info),
  };
};

// In the application
export class Billing extends DurableObject<Env> {
  private readonly jobs = new Durability({ context: this.ctx, handlers });
  private readonly alerts = alerts(this.ctx);

  alarm(info?: AlarmInvocationInfo) {
    return this.jobs.alarm(info); // also runs the library's alarms
  }
}
```

Install durability once per Worker, as a peer dependency of libraries that use it: a second copy reaching the same object throws instead of fighting the first over its alarm.

### Define a primitive

`DurabilityScheduler.define()` returns a constructor for an application or library primitive. Instantiate it with the same scheduler as the built-in helpers. Queries read directly; mutations and scheduled runs commit synchronously with the shared alarm.

```ts
const Sessions = DurabilityScheduler.define({
  name: 'sessions',
  migrations,
  defaults: { ttlMs: 60_000 },
  queries: { active },
  mutations: { renew },
  schedule: { next: earliestExpiry, run: expireDue },
});

const admins = new Sessions({ scheduler, channel: 'admins', ttlMs: 30_000 });
admins.renew('session-42');
```

Each method receives `{ sql, channel, now, options }` before its caller arguments. Scope your SQL by channel; all instances share the object's database. Omit `schedule` if no deadlines are needed. See the [complete session expiry example](https://durability.shirei.dev/primitives/scheduler/#define-a-primitive).

### Channels

`Durability`, `DurabilityAlarms`, `DurabilityFanout`, `DurabilityOutbox`, `DurabilitySchedule`, `DurabilityMachine`, `DurabilityLog`, `DurabilitySemaphore`, `DurabilitySemaphoreQueue`, `DurabilityTopology`, and `DurabilitySocket` accept `channel`, defaulting to `default`. Each channel of a helper kind holds one instance. Instances on different channels share the scheduler but not their records: IDs and names are scoped to a channel, and each instance's operations affect only its own state. A library should use a channel of its own, so the application can use the same helper and the same IDs without either seeing the other's work:

```ts
// In a library
const jobs = new Durability({
  context: ctx,
  channel: 'durable-alerts',
  handlers: { notify },
});

// In the application, on the default channel
const jobs = new Durability({ context: this.ctx, handlers: { charge } });
// Both can register { id: 'invoice-1' }; they are different calls.
```

Attaching a second instance to a channel already in use throws `Durability for channel "durable-alerts" is already attached to this scheduler`. Due operations, alarms, fanout deliveries and outbox entries in replace mode of a channel no instance attached are retained and postponed a minute, with a `durability.channel_missing` report. Custom-timed schedule and semaphore state and outbox entries in queue mode are retained unchanged while its owner is absent; reattaching it reconciles any pending work. Data-only log and socket history remains stored. Channel identity is part of persisted keys; existing records and memoized results migrate to `default` without changing their IDs or names. Schema downgrades refuse to discard non-default-channel state. Deliberately remove that state before rolling back: draining or cancelling work may still leave counters or tombstones. `DurabilityAlarms` and `DurabilityOutbox` take the same `channel` option: an application and a library can both have an alarm called `check`, each with its own handler, policy, and lifecycle hook:

```ts
const reminders = new DurabilityAlarms({
  context: this.ctx,
  handlers: { check },
});
const alerts = new DurabilityAlarms({
  context: this.ctx,
  channel: 'durable-alerts',
  retries: { maxAttempts: 5 },
  handlers: { check: () => runChecks(this.ctx) },
});
```

Within a channel, a due alarm whose name has no handler, such as one a deploy removed, fails through that channel's instance.

## Memoize

A retried attempt runs the whole handler again. To reuse saved results across attempts, wrap work in `memoize(key, callback)`, which operation handlers, named alarm handlers, and [fanout messages](#independent-delivery) all receive. Once a result is saved, the current attempt and later retries can reuse it instead of running the callback:

```ts
const deliver = async ({ payload, memoize }: DurableCall<Batch>) => {
  const targets = await memoize('targets', () => lookUpTargets(payload));
  const results = await Promise.allSettled(
    targets.map((target) =>
      memoize(`send:${target.id}`, () => send(target, payload.events))
    )
  );
  const failed = results.filter((result) => result.status === 'rejected');
  if (failed.length > 0) {
    throw new AggregateError(failed.map((result) => result.reason));
  }
};
```

Here a retry sends only to the targets that failed, and does not look them up again.

- **Keys.** A key is a non-empty string that identifies one piece of work within the operation or alarm occurrence. Within one attempt, a second call for a running key rejects instead of waiting, even inside that key's callback. A retry can run the callback again if the previous attempt lost ownership before saving its result.
- **Results.** A callback that throws persists nothing; the next call with that key runs it again. Results must be JSON-serializable, and `memoize` returns the persisted form even on the first run, so a replay sees the same value. A result that cannot be serialized fails the work with `DurableMemoSerializationError` and no retry.
- **Ownership.** Only the current attempt can read or save results. Once a retry starts, an alarm is rescheduled, or the record is purged, `memoize` calls from the previous attempt reject even for saved keys. A callback still running on that attempt rejects instead of writing its result.
- **Limits.** One operation, alarm occurrence, or fanout delivery may memoize at most `maxMemosPerRecord` (1,000) keys, and each serialized result may be at most `maxMemoBytes` (1 MiB) of UTF-8. A call that would exceed either fails the work with `DurableMemoLimitError` and no retry; a key that would exceed the count is rejected before its callback runs.
- **Cleanup.** Memoized results are deleted in the transaction that settles the operation (completed or failed), the alarm occurrence, or the fanout delivery (acked or dead-lettered), when a named alarm is rescheduled, and by `purgeBefore`. Nothing is kept once the work is done.
- **Tracking.** Pending operations and alarms list their memoized keys as `state.memoized` in [`DurabilityTracker`](#tracking-work-experimental) records, in the order they were saved. Results themselves are not exposed.

Memoizing does not change delivery semantics. A process can stop after a callback's side effect succeeds but before its result commits, so the callback can run again; keep its side effects idempotent.

## Storage

Durability stores its records in the object's SQLite database. Configure the Durable Object class with `new_sqlite_classes`:

```jsonc
{
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["ImageJobs"] }],
}
```

`Durability` creates and migrates `durability_calls`; `DurabilityAlarms` does the same for `durability_alarms`. Both also create `durability_memos`, which they share. All histories are tracked in the shared `durability_migrations` table and only the constructed helpers' tables exist. Reverting either helper's schema leaves `durability_memos` in place for the other.

### Explicit migrations

Rollbacks are explicit because reverting the initial migration deletes records:

```ts
import { Durability, DurabilityAlarms } from 'durability';

Durability.migrate(this.ctx, 'durability_0001_create_calls');
Durability.migrate(this.ctx, null); // remove the operations schema entirely
DurabilityAlarms.migrate(this.ctx, null); // remove the named alarm schema
```

Passing a name moves that capability's schema to exactly that version. Each batch of migrations applies or reverts in one synchronous transaction, so a failure leaves the schema untouched.

Built-in primitives can apply or revert any number of migrations in one transaction. On downgrade, the version you deploy runs the stored `down` scripts for migrations it doesn't recognize, newest first. Check the version you're rolling back to: older releases may still refuse more than two unknown migrations. The `durability_migrations` table is dropped once no durability history remains.

### Application schemas

`migrate` keeps application history in a separate table (`schema_migrations` unless `table` is set). To guard against accidentally deploying old application code, it rejects the entire batch if more than two migrations in that history are unknown. This limit also applies to custom primitives registered with `DurabilityScheduler.define()`.

```ts
import { DurableObject } from 'cloudflare:workers';
import { migrate, type DurableMigrations } from 'durability';

const migrations: DurableMigrations = [
  {
    name: '0001_create_jobs',
    up: 'CREATE TABLE jobs (id TEXT PRIMARY KEY);',
    down: 'DROP TABLE jobs;',
  },
];

export class Jobs extends DurableObject {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    migrate(ctx.storage, migrations);
  }
}
```

Pass `target` to move to a named migration, or `null` to revert every migration and drop the history table.

## Retries, timeouts, and terminal failures

Attempts use exponential backoff with equal jitter, stop after five attempts, and time out after five minutes by default. The retry `delay` function fully controls scheduling and can be overridden globally or per method on either helper:

```ts
import { exponential, jitter } from 'durability/utils';

const durability = new Durability({
  context: this.ctx,
  handlers,
  attemptTimeoutMs: 60_000,
  retries: {
    maxAttempts: 5,
    delay: (attempt) => jitter(exponential(attempt)),
  },
  methods: {
    resizeImage: {
      attemptTimeoutMs: 10 * 60_000,
      retries: {
        maxAttempts: 2,
        delay: (attempt) => exponential(attempt, 500, 30_000),
      },
    },
  },
});
```

Each attempt receives its own `AbortSignal`. A timed-out operation follows the normal retry policy; a timed-out named alarm is terminal unless `retryTimeouts` is set. A timeout ends the attempt: its concurrency permit is returned and the next attempt starts on schedule, whether or not the handler has stopped. Nothing can stop a running handler, so one that ignores abort keeps running beside the retry; its result is discarded, and once the retry has started its `memoize` calls reject. Stop work when the signal aborts, and make side effects safe to repeat.

Throw `NonRetryableError` to move work directly to `failed` without another attempt. Errors named `NonRetryableError` from other packages, such as `cloudflare:workflows`, are recognized too.

Throw `RetryAfterError` with a delay in milliseconds to ask for the next retry no sooner than that long from the failure, for example to honour an HTTP `Retry-After`. The delay is a floor. The retry waits for the longer of the policy's `delay` and the hint, still counts against `maxAttempts`, and is terminal on the last attempt. `NonRetryableError` wins over it. A same-named error from another copy of the package is recognized too. Fanout `retry(delayMs)` and outbox `retry(delayMs)` already set explicit delays and are unchanged.

## Identity and attempt numbers

A handler receives several identifiers; only some are stable:

- **Operation `id`** (operations) and **`idempotencyKey`** (named alarms) are the logical identity. They are stable across every attempt and retry, so they are the only safe deduplication keys for downstream services.
- **`operation` / `name`** is the handler the work was registered under.
- **`attempt`** is the one-based ordinal of the current attempt, claimed in a durable write before the handler runs. It is retry/logging context, not an execution identity.
- **Named-alarm generation** is an internal token minted per scheduled occurrence; it backs `idempotencyKey` and is not exposed directly.

`attempt` is operational context for retry policies and logging, not a record of what the handler did. It is not strictly unique per handler entry: an entry whose claim write never commits can see the same number again on recovery. Cloudflare's output gates hold that entry's outbound fetches and RPCs until its storage writes are confirmed and discard them if the write is lost, so a replayed ordinal never corresponds to an escaped external effect — but it is still not a reliable "what already happened" signal.

That is why `attempt === 1` is not a durable "first run" gate. Attempt 1 can fail or time out before or after its effect, and retries carry a higher ordinal, so gating on the number either skips the effect forever once it increments or cannot tell whether the effect already ran. Gate once-only work on durable state keyed by the stable `id` instead, preferably in the authoritative receiver:

```ts
// Wrong: attempt is not a record of whether the effect ran. If attempt 1
// fails after charging, the retry (attempt 2) skips the charge; if it fails
// before, nothing distinguishes that from success.
if (attempt === 1) {
  await chargeCard(payload);
}

// Right: the receiver dedupes on the stable id, independent of attempt.
await this.env.BILLING.chargeOnce(id, payload);
```

## Delivery semantics and concurrency

Work is delivered at least once, as the [delivery and safety contract](#delivery-and-safety-contract) describes. A process can stop after a side effect succeeds but before its completion record commits, so handlers should be idempotent and pass the call ID or alarm `idempotencyKey` to external services.

`alarmConcurrency` defaults to 10 and is one FIFO limit shared by eager operation handlers, timer-driven work, and physical-alarm work attached to the same scheduler. Newly registered operations start eagerly only when a permit is immediately available. Work due before the physical-alarm minimum enters the same queue when its in-memory timer fires.

Completion records are retained indefinitely so IDs remain deduplicated. The scheduler owns the Durable Object's alarm; compose unrelated scheduled work as named alarms instead of replacing the physical alarm.

## Load envelope

`pnpm bench:load` runs an opt-in Workerd characterization suite (`bench/`, excluded from `pnpm test`) that drains large backlogs, a zero-delay retry storm, and a mixed operation plus named-alarm workload, emitting one machine-readable `BENCH {...}` JSON line per scenario. The numbers below come from that suite on `compatibility_date` `2026-07-07` with the default `alarmConcurrency` of 10; treat them as a tested envelope on one machine, not a platform capacity promise.

- A live object drains its backlog eagerly and through in-memory timers, so 100, 1,000, and 10,000 simultaneously due operations all complete with no lost calls, no extra terminal transitions, and nothing left pending. The physical alarm is a post-eviction fallback, not the live drain path.
- Each retained completed row costs roughly 200–260 bytes plus the serialized payload and result; 10,000 empty-payload operations occupy about 2 MB of `databaseSize`. Rows are never reclaimed automatically, so storage grows linearly until `purgeBefore` runs.
- `alarmConcurrency` is one shared budget: a mixed backlog of overlapping operations and a named alarm never exceeds 10 concurrent handlers in total, rather than 10 per category.
- A zero-delay retry storm performs exactly one attempt per retry with no extra work and settles every operation.

## Destructive retention purge

`purgeBefore(timestamp)` on either helper deletes that helper's records created strictly before `timestamp`, regardless of status, and returns the count. Records created exactly at the cutoff are retained.

```ts
const removedOperations = await this.durability.purgeBefore(retentionCutoff);
const removedAlarms = await this.alarms.purgeBefore(retentionCutoff);
```

The purge runs in one transaction. It best-effort aborts matching active handlers, but cannot force an abort-ignoring handler to stop. Operation IDs can be reused immediately; a late old generation cannot overwrite the replacement record.

## Deleting an object's storage

An object whose work is over can delete everything it stores. `ctx.storage.deleteAll()` under running helpers is unsafe: an attempt that settles afterwards writes into the emptied database, and the scheduler may arm the alarm again. `scheduler.destroy()` does it in order:

```ts
async close() {
  await this.scheduler.destroy();
}
```

- **No new work.** From the call on, no operation or named alarm attempt starts and `alarm()` returns without running anything.
- **Work in flight.** It waits up to `waitMs` (default 30 seconds, `destroy({ waitMs })`) for running attempts to settle. Attempts still running then have their `signal` aborted with `DurabilityDestroyedError` and are not waited for further. Outbox publications and deliveries in flight are waited for the same way, and a queue-mode delivery still running then has its `signal` aborted; no outbox starts another, and a publication or delivery that finishes after the wait writes nothing. Deliveries and scheduled runs in flight in `DurabilityFanout` and `DurabilitySchedule` are not waited for; let them drain before calling it.
- **Deletion.** The storage and the alarm are deleted in one turn, so they commit together.
- **Afterwards.** Every write through a helper on this scheduler throws `DurabilityDestroyedError`, so a handler that settles late cannot write anything back. Reads, and a `DurabilitySocket` publish, find the tables gone and fail. The next instance of the object starts with empty storage and creates its tables again when its helpers are constructed.

## In-memory timeouts

The runtime makes the global `setTimeout` throw `QuotaExceededError` once 10,000 timers are pending in one Durable Object. The helpers keep their own timeouts in a min-heap behind one native timer, and `scheduler.setTimeout` puts yours in the same heap, so the number pending does not count against that limit:

```ts
const cancel = this.scheduler.setTimeout(() => {
  this.sockets.get(id)?.close(4000, 'Idle');
}, 30_000);

cancel();
```

It returns a cancel function instead of an id. Callbacks due at the same time run one after another in one task, and one that throws is reported as `durability.timer.callback_failed` instead of becoming an uncaught exception. The timeout exists only in memory, so an eviction drops it; use a named alarm for work that must still run after one.

## Experimental options

These options, methods, and capabilities are opt-in: none takes effect unless you set, call, or construct it, so leaving them alone keeps every behavior described above. Their names and behavior may change in a minor release. Scheduler options can also be passed to a helper configured with `context`.

```ts
const scheduler = new DurabilityScheduler({
  context: this.ctx,
  liveTimers: true,
});

const alarms = new DurabilityAlarms({
  scheduler,
  handlers: { tick: async () => this.enqueueDueRuns() },
});

await alarms.tick.cancel();
```

### `liveTimers` (scheduler)

`liveTimers?: boolean`. Due work starts from an in-memory timer at its exact scheduled time, however far beyond `alarmMinDelayMs`, and an alarm pass skips records that are already running instead of waiting for them, so a long handler no longer delays newly due work. The physical alarm stays armed at the usual bounded delay as the eviction fallback, and the handoff before the alarm wall-time limit is unchanged.

Gives up: every settled attempt runs one more reconciliation transaction to re-arm the timer, and timers do not survive eviction, so after one the work runs only when the physical alarm fires. Attempts interrupted by the eviction are counted as usual, so an operation with `maxAttempts: 1` fails instead of running again.

### `cancel` (named alarm method)

`alarms.<name>.cancel(): Promise<boolean>`. This deletes the alarm's pending occurrence and its memos and reconciles the physical alarm in one transaction, then aborts the `signal` only if the running attempt belongs to the deleted occurrence. Cancelling a replacement does not abort an earlier handler still running under the same name. The deleted occurrence cannot retry. It resolves `true` when a pending occurrence was deleted. Failed occurrences are left for `purgeBefore`.

Gives up: cancelling does not stop later scheduling. A call to the scheduling method after `cancel`, including one from the running handler before it returns, schedules a new occurrence.

### `onAlarmRetry` (scheduler)

`onAlarmRetry?: (info: AlarmRetryInfo) => void | Promise<void>`, where `info` is `{ error: { name, message }, retryInMs, retryCount?, isRetry?, objectId? }`. It is called each time an alarm run fails and the scheduler re-arms its own fallback alarm (see [When a run cannot finish](#when-a-run-cannot-finish)), so the error can go to an external service. `retryInMs` is `alarmMinDelayMs`; `retryCount` and `isRetry` come from the platform's `AlarmInvocationInfo` when the invocation carried one, and `objectId` from the context.

The `durability.alarm.failed` report still happens. The hook is best effort: it runs after the fallback is armed, a returned promise is passed to `waitUntil`, and a throw or rejection is only reported as `durability.alarm.retry_hook_failed`, so it cannot change scheduling. It is not called when even the fallback cannot be armed, because the failure then reaches the platform.

```ts
const scheduler = new DurabilityScheduler({
  context: this.ctx,
  onAlarmRetry: (info) => this.env.ERRORS.send(info),
});
```

### `DurabilitySchedule`

`DurabilitySchedule` is exported from `durability/experimental`. It runs one recurring schedule per channel of a Durable Object: each tick starts a run, runs overlap, every run is tracked on its own, and its outcome is reported once and then forgotten. It replaces a `DurabilityAlarms` tick that registers a `Durability` operation per run, which needs retained records to deduplicate and keeps them until purged.

```ts
import { DurableObject } from 'cloudflare:workers';
import { DurabilityScheduler } from 'durability';
import { DurabilitySchedule } from 'durability/experimental';
import { nextCronTime } from './cron';

export class Cron extends DurableObject<Env> {
  private readonly scheduler = new DurabilityScheduler({ context: this.ctx });
  private readonly schedule = new DurabilitySchedule({
    scheduler: this.scheduler,
    // Durability ships no cron parser: return the first tick after `after`.
    nextOccurrence: (expression, after) => nextCronTime(expression, after),
    run: ({ scheduledTime, idempotencyKey, signal }) =>
      this.env.TARGET.fire({ scheduledTime, idempotencyKey }, { signal }),
    onOutcome: (run, outcome) => this.env.TARGET.report(run, outcome),
    maxConcurrentRuns: 20,
    runTimeoutMs: 15 * 60_000,
  });

  configure(expression: string, version: number) {
    // Spread objects sharing an expression over the first 30 seconds.
    return this.schedule.set({
      expression,
      version,
      jitterMs: { maxMs: 30_000 },
    });
  }

  remove(version: number) {
    return this.schedule.cancel(version);
  }

  override alarm(info?: AlarmInvocationInfo) {
    return this.scheduler.alarm(info);
  }
}
```

- **Versions.** `set({ expression, version })` stores the schedule and its next tick only when `version` is higher than the stored one, and resolves `true` when it did. A lower version is ignored. The same version changes nothing but reconciles the physical alarm, so resending it repairs a lost alarm. The expression is opaque; only `nextOccurrence(expression, after)` reads it, and it must return a safe integer after `after` whose sum with the jitter is also safe, or `undefined` to stop ticking. It must be synchronous; when its answers change, call `reschedule()`. `get()` returns `{ expression, version, jitterMs, nextAt }`, where `nextAt` is the next tick's nominal time, or `undefined` when no schedule is live.
- **Jitter.** `set({ expression, version, jitterMs })` delays every tick by one fixed offset, so many objects sharing a popular expression do not all fire at the same instant. `jitterMs` is either a non-negative integer, the offset itself, or `{ maxMs }`, which picks an offset uniformly in `[0, maxMs]` when the version is stored. It defaults to 0, and both forms are at most 2^31 - 1 ms. The offset is stored in the schedule's row, so it costs no write per run, and resending the same version keeps it; only a new version picks a new one. A tick's nominal time `scheduledTime` is what `nextOccurrence` returned, and it fires at `dueAt`, which is `scheduledTime + jitterMs`. `idempotencyKey` derives from `scheduledTime`, and the next tick is always searched from nominal times, so the offset never drifts. Keep `jitterMs` below the expression's interval; durability cannot know the interval of an opaque expression. A larger offset is allowed: every tick still fires once, in nominal order, each `jitterMs` after its nominal time, even when that is after the next tick's nominal time.
- **Cancel.** `cancel(version?)` stops future ticks and resolves `true` when a schedule was live. Recorded runs, including queued ones, still finish and report. With a version, the cancel is ignored when the stored version is higher, and is otherwise kept as a one-row tombstone so a delayed `set` of that version or lower cannot revive the schedule.
- **Reschedule.** `nextOccurrence` may give different answers over time, for example when it reads which ticks the object owns from its own storage. Durability stores the next tick when it fires the previous one, so after such a change the stored tick can be later than one the object now has to fire. `reschedule()` asks `nextOccurrence` again and resolves `true` when the stored next tick changed, moving the alarm earlier or later in the same transaction, as a tick does, so a tick less than `alarmMinDelayMs` away fires from the in-memory timer. It searches from `now - jitterMs`, but not before the current version was set, so the new next tick is the first whose `dueAt` is still ahead: a tick whose nominal time passed but whose `dueAt` has not is kept, and ticks whose `dueAt` already passed are skipped, not collapsed into a catch-up run. A stored tick that is already due is left to the alarm, which fires it and then asks `nextOccurrence` as usual. `reschedule()` resolves `false` in that case, when nothing changed, and when no schedule is live, cancelled or never set; it then changes nothing. Only the next tick is rewritten: the version, the stored jitter (a `{ maxMs }` offset is not picked again), a versioned cancel's tombstone, runs already due, queued or running, and outcome retries stay as they were, so `set` and `cancel` keep ordering by version. Use it when the version cannot change, for example because it also orders cancels. The `durability_0038_schedule_start_after` migration adds the version start time (zero for existing schedules), so increasing jitter in a new version cannot replay an earlier version's tick. When `nextOccurrence` now returns `undefined`, ticking stops as it does after a tick, and a later `reschedule()` can resume it.
- **One tick, one run.** A tick inserts its run in the transaction that advances the stored next tick, so a replayed or duplicated alarm finds the cursor already moved and cannot fire the tick again; deduplication needs no finished-run records. When ticks were missed, for example while the object was down, they collapse into one run for the earliest missed time, and the next tick is the first whose `dueAt` is after now. A `nextOccurrence` that throws or returns an invalid time rolls the tick back and fails the alarm run, which is retried at `alarmMinDelayMs` and reported through `onAlarmRetry`.
- **Runs.** `run({ scheduledTime, dueAt, idempotencyKey, signal })` starts outside the alarm pass that recorded it, so a long run never delays later ticks. `idempotencyKey` is `<objectId>:<scheduledTime>`; on a named channel it ends with `:` and the JSON-encoded channel name, such as `<objectId>:<scheduledTime>:"library"`, so it never equals a default-channel key or another channel's. At most `maxConcurrentRuns` (default 10) are in flight; later runs wait durably in tick order. This limit is separate from the scheduler's `alarmConcurrency`. A run that throws, or exceeds `runTimeoutMs` (default 15 minutes, which aborts its `signal`), is `errored`. A run is attempted at most once and never retried. A timed-out run keeps its slot until its handler actually settles.
- **Keeping the object alive.** While runs or outcome deliveries are in flight, the alarm pass stays pending, so an alarm invocation stays open and holds the object in memory; it fires the next ticks and outcome retries itself, at their exact times. Before the wall-time limit the scheduler hands off at `alarmHandoffMs`, and the next alarm, at most `alarmMinDelayMs` later, joins the same loop. Other writes in between leave that alarm in place. A tick started by an in-memory timer is joined by the next physical alarm. Other helpers on the same scheduler still run on each alarm pass, but work of theirs that becomes due during the hold waits for it unless the scheduler uses `liveTimers`.
- **Interrupted runs.** A run still marked running when no live instance holds it, for example after the object was evicted, reset, or redeployed mid-run, is reported as `errored` with `ScheduledRunInterruptedError` on the next alarm, and is not run again. Without `onOutcome`, it is not reported either. Outside a handoff, while a run or outcome delivery is in flight, the physical alarm stays on the next tick, which is its eviction fallback, so an interrupted run is reported by the next tick at the latest, or on the next pending wake when no tick is left. If only held work remains, the scheduler uses `alarmMinDelayMs`.
- **Outcomes.** `onOutcome` is optional: leave it out when nothing acts on outcomes, and a run lost to an eviction is not reported. `onOutcome(run, outcome)` receives `{ scheduledTime, dueAt, idempotencyKey, attempt }` and `{ status: 'complete' }` or `{ status: 'errored', error: { name, message } }`. The outcome is persisted before the first delivery, so delivery is at least once with the same outcome, even across a crash. A crash before acknowledgement may repeat the same attempt number; a timed-out callback’s late return cannot acknowledge a retry. Returning on time acknowledges it and deletes the run's row; nothing about the run is kept afterwards. Throwing, or exceeding `outcomeTimeoutMs` (default 60 seconds), retries it with `outcomeRetries.delay(attempt)` (default jittered exponential capped at 5 minutes) up to `outcomeRetries.maxAttempts` (default 10) recorded failures. After the last, the row is deleted, `durability.schedule.outcome_dead_lettered` is reported, and a `dead_lettered` lifecycle event is emitted.
- **Storage.** Two tables keyed by channel with no secondary indexes: `durability_schedule` holds one row per channel's schedule and `durability_schedule_runs` holds one small row per run from its tick until its outcome is delivered. A run writes four rows: the tick's cursor update and run insert, the outcome update, and the delete on delivery. It also arms the physical alarm once, for the next tick, and each `setAlarm()` is billed as a row written. A run that waits for a slot writes one more row, and each failed delivery one more. Without `onOutcome`, a run that starts right away has no row, so a tick writes only the cursor update and the alarm; a run that waits for a slot has one until it starts.
- **Lifecycle events.** `onLifecycleEvent` receives `scheduled_run` events keyed by `idempotencyKey`: `due` (with `queued`), `started`, `settled` (with `outcome`, `error`, and `durationMs`), `outcome_retry`, and `dead_lettered`. Like every lifecycle hook, it is best effort.

- **Channels.** `channel` (default `default`) gives each instance its own schedule, versions, cancels, runs, outcome deliveries, and hooks, so a library can keep a schedule of its own in an object whose application has one; both may tick at the same scheduled time. One instance attaches per channel; attaching a second throws `DurabilitySchedule for channel "library" is already attached to this scheduler`. A channel whose runs hold the alarm invocation open does not delay another channel's ticks. Interrupted-run recovery only looks at the instance's own channel. The schedule and runs of a channel no instance attached, such as one a deploy removed, are kept unchanged and do not arm the alarm, with a `durability.channel_missing` report; reattaching that channel restores its alarm without requiring another application write, and its next alarm pass reports interrupted runs and fires missed ticks under the rules above. The `durability_0018_schedule_channels` migration moves an existing schedule and its runs to the default channel without changing their idempotency keys. Downgrading refuses to discard the schedules, including cancelled ones, and runs of named channels; let their outcomes deliver and remove their rows before rolling back.

Construct each channel's schedule once per object instance, as with every helper. `DurabilitySchedule.migrate(this.ctx, null)` removes its schema.

## Native Cloudflare Workflow events (experimental)

Define the public messages in a dedicated module. Return `null` to omit an event.

```ts
// video.workflow-events.ts
import { workflowEvents } from 'durability/experimental/workflows';

export const videoProgress = workflowEvents((event) =>
  event.type === 'step_completed'
    ? { type: 'finished', step: event.stepName }
    : null
);
```

In your authorized Worker route, return `videoProgress.stream(request, instance)`. With `workflowEventsPlugin()` from `durability/experimental/workflows/vite` installed in Vite, the browser imports the same name without bundling the projection:

```ts
import { videoProgress } from './video.workflow-events';

const unsubscribe = videoProgress.subscribe('/api/videos/v42/events', {
  finished: ({ step }) => console.log(step),
});
```

The app creates the run and checks access on every connection. Unsubscribing never terminates the run. See the [Hono and browser example](https://durability.build/reference/workflow-events/) for Vite setup, cursor resumption and runtime requirements.

## Durable state machines (experimental)

`DurabilityMachine` is exported from `durability/experimental/xstate` and may change in a minor release; pin an exact version when depending on it. It runs on [XState](https://stately.ai/docs/xstate) 6, which is in beta: `xstate@6.0.0-beta.8` is an optional peer dependency, pinned to that exact version because its API still moves between betas. Install it only when you use this entry point. The entry point also exports the `Machine*Error` classes named below.

It runs an XState machine durably in a Durable Object, and does three things for it. It stores the machine's snapshot and applies each event in one synchronous commit. It keeps the machine's timers (`after`, `timeout`, delayed events) durable. And it runs the live work the machine's states invoke, in memory, for as long as their state is active. Nothing else of the machine is durable: a call that must happen at least once is a message the machine stages in an [outbox](#outbox-experimental), as shown [below](#composing-the-machine-and-the-outbox).

```ts
import { DurableObject } from 'cloudflare:workers';
import { DurabilityOutbox } from 'durability/experimental';
import { DurabilityMachine } from 'durability/experimental/xstate';
import { createAsyncLogic, setup, types } from 'xstate';

const orderMachine = setup({
  schemas: {
    context: types<{ orderId: string; receipt?: string }>(),
    input: types<{ orderId: string }>(),
    events: {
      PAY: types<{}>(),
      CANCEL: types<{}>(),
      // The replies to the charge the machine asked for.
      CHARGED: types<{ receipt: string }>(),
      CHARGE_FAILED: types<{}>(),
    },
  },
  // The Durable Object, which has the bindings, replaces both.
  actions: { charge: (_orderId: string): void => undefined },
  actors: {
    trackShipment: createAsyncLogic<
      'delivered' | 'returned',
      { orderId: string }
    >({
      run: () => Promise.reject(new Error('trackShipment is not provided')),
    }),
  },
}).createMachine({
  id: 'order',
  version: '1',
  initial: 'awaitingPayment',
  context: ({ input }) => ({ orderId: input.orderId }),
  states: {
    awaitingPayment: {
      // A deadline of the state: a durable timer, deleted when the state is left.
      timeout: 30 * 60_000,
      onTimeout: { target: 'cancelled' },
      on: { PAY: { target: 'charging' }, CANCEL: { target: 'cancelled' } },
    },
    charging: {
      // A message: the action stages it in the commit that enters the state.
      entry: ({ context, actions }, enq) => {
        enq(actions.charge, context.orderId);
      },
      on: {
        CHARGED: ({ event }) => ({
          target: 'shipping',
          context: { receipt: event.receipt },
        }),
        CHARGE_FAILED: { target: 'awaitingPayment' },
      },
    },
    shipping: {
      // Live work: runs in memory while the order is in this state.
      invoke: {
        src: 'trackShipment',
        input: ({ context }) => ({ orderId: context.orderId }),
        onDone: ({ event }) => ({
          target: event.output === 'returned' ? 'cancelled' : 'delivered',
        }),
        onError: { target: 'shipping', reenter: true },
      },
    },
    delivered: { type: 'final' },
    cancelled: { type: 'final' },
  },
});

export class Order extends DurableObject<Env> {
  // Durable messages: delivered in order, at least once, each answered
  // inside the commit that settles it.
  private readonly payments = new DurabilityOutbox<
    { orderId: string },
    { id: string }
  >({
    context: this.ctx,
    mode: 'queue',
    deliver: ({ key, value, signal }) =>
      this.env.PAYMENTS.charge(value.orderId, { idempotencyKey: key, signal }),
    onDelivered: (_entry, receipt) => {
      this.order.send({ type: 'CHARGED', receipt: receipt.id });
    },
    onDeadLettered: () => {
      this.order.send({ type: 'CHARGE_FAILED' });
    },
  });

  private readonly order = new DurabilityMachine({
    context: this.ctx,
    machine: orderMachine.provide({
      actions: {
        charge: (orderId) => {
          this.payments.stageSync(this.order.idempotencyKey(), { orderId });
        },
      },
      actors: {
        trackShipment: createAsyncLogic<
          'delivered' | 'returned',
          { orderId: string }
        >({
          run: ({ input, signal }) =>
            this.env.CARRIER.waitForOutcome(input.orderId, { signal }),
        }),
      },
    }),
    destroyOnDone: 'afterDeliveries',
  });

  place(orderId: string) {
    return this.order.start({ orderId }).value;
  }

  pay() {
    // false: "not allowed in this state".
    return this.order.send({ type: 'PAY' }).accepted;
  }

  status() {
    return this.order.snapshot?.value;
  }

  alarm(info?: AlarmInvocationInfo) {
    return this.order.alarm(info);
  }
}
```

- **Starting.** `start(input?)` enters the machine's initial state if the instance has no stored snapshot, and returns the snapshot either way, so it can be called on every request. `snapshot` is `undefined` before that, and `send` throws `MachineNotStartedError`. Constructing the helper writes no machine state; like every helper it creates its tables the first time.
- **One event, one commit.** `send(event)` is synchronous. XState computes the transition, and the helper writes the new snapshot, every timer change and everything the machine's actions write in one synchronous block that joins whatever the caller wrote in the same turn. An application can therefore write its own rows and send an event atomically, with or without `ctx.storage.transactionSync()`. If anything in it throws, nothing is written and the snapshot in memory is unchanged. It returns `{ accepted, snapshot }`: `accepted` is `false` when the machine has no transition for the event in its current state, which writes nothing. `snapshot` is read from memory.
- **Actions** are the functions a transition enqueues with `enq(action, ...args)`, named or inline. They run inside the transition's commit and must be synchronous: an action may write the application's own rows or stage a message with an outbox's `stageSync`, and all of it commits or rolls back with the transition. An action that returns a promise fails the event with `MachineActionError`; make asynchronous work a message or live work. The machine's transition functions run inside the commit too. Sending an event to the helper from inside one of its own transitions throws `MachineTransitionInProgressError`: use `enq.raise`. Another helper's machine, such as one kept per item on its own channel, can be started or sent an event from an action, and its commit joins the transition's.
- **Idempotency keys.** Inside an action, `idempotencyKey()` returns a key that no other action of the instance shares: the machine's id, the instance key if it has one, the instance's start id, and XState's id of the action's effect, `<transition index>:<effect index>`, for example `order:6f1c2a9e-4b7d-4e0a-9c3f-2d8b5e7a1c04:1:1`. An action never runs twice, because it runs in the commit that records its transition, so the key identifies what the action hands on, such as the entry it stages in an outbox. The start id is a random UUID stored with the instance when it is started, so that an instance started again under a deleted key does not repeat keys.
- **Timers.** A delayed transition (`after`), a state's or an invocation's deadline (`timeout` with `onTimeout`) and a delayed event (`enq.raise` or `enq.sendTo` with a `delay`) are each a row, written in the commit that schedules them and deleted in the commit that cancels them, so no restart of the object can leave a timer without its state or a state without its timer. A row is keyed as XState keys the timer and holds the time it is due. When it is due the scheduler wakes the helper, which hands XState the timer's firing; XState drops one it no longer holds as pending. For a delayed `sendTo` targeting the machine itself, the timer is consumed in the same commit as the receiving transition. If that transition throws, the timer is retried after 15 seconds. Delivery to a child actor remains in memory. Timers fire from the object's alarm, which is never sooner than `alarmMinDelayMs`; a timer due sooner than that, or any timer with the scheduler's [`liveTimers`](#livetimers-scheduler), fires from memory at its time while the object is alive.
- **Live work.** An actor a state invokes, or a transition spawns, is live work when it is made with `createAsyncLogic` or `createCallbackLogic`. It is XState's own child actor, with XState's arguments (`input`, `signal`, `self`, `system`; `sendBack` and `receive` for a callback). It is started once the commit that entered its state stands, and stopped once the commit that leaves the state does: the `signal` aborts, or the callback's cleanup runs. A result is sent to the machine as XState's `xstate.done.actor` event, a rejection as `xstate.error.actor`, and what a callback passes to `sendBack` as an ordinary event, each in one commit. It is not retried and nothing of it is stored but that the state calls for it, with its input.
  - _Result after its state was left, or re-entered:_ dropped by XState. Re-entering (`reenter: true`) stops the running actor and starts another.
  - _Eviction:_ the actor is gone. On the next wake of the object, a request or the alarm, the helper starts it again from the beginning with the same input, so it must be safe to run again. This is the one thing the helper adds to what XState means by an invocation. Before it starts the actor, the helper sends the machine `{ type: 'durability.interrupted', actorId }`. A machine that has a transition for it can leave the state, and the actor is then not started; one that has none keeps its state. If the interruption transition throws, the actor stays stopped and the helper retries the transition after 15 seconds. Another eviction resets that wait. Declare the event in the machine's `schemas.events` to handle it; `send` refuses it, like every event type that starts with `durability.` or `xstate.`.
  - _A timer due on the same wake:_ fired first. An actor whose state it leaves is not started.
  - _A deadline for the work:_ use the invocation's `timeout`, which is a durable timer. The `timeout` option of `createAsyncLogic` is a timer in memory, which starts again with the actor.
- **Errors nothing handles.** XState ends a machine for good, with status `error`, when it has no transition for a child actor's error. Here an instance must not become inert because a handler is missing: the error is reported (`durability.machine.actor_error_unhandled`, and the lifecycle event `actor_error_unhandled`), the state is kept, and the actor is not started again.
- **Rolled-back callers.** A caller's transaction that rolls back after `send` returned also undoes the commit. The helper notices before anything else runs: live work of a transition starts, and subscribers hear of it, only after the synchronous code around the commit has finished and the stored row still matches. `start`, `send` and `delete` first compare the stored revision with the one in memory, one row read, so they act on the stored instance even in the same turn as a rollback, and a later rollback of an asynchronous `ctx.storage.transaction()` is noticed at the next of them; by then the transition's live work has started and subscribers have heard of it, so prefer `transactionSync` around a `send`. The instance is then read from storage again, and its live work is stopped and started again as after an eviction. The `snapshot` getter reads memory, which follows a rollback in the next microtask.
- **Final states.** A machine that reaches a top-level final state is done: every later event is refused. `destroyOnDone` destroys the object's storage with [`scheduler.destroy()`](#deleting-an-objects-storage) once the default instance is done. `'afterDeliveries'` waits until both outbox tables are empty. If a deployment removes a channel or changes its mode, reattach the original channel in its original mode to deliver any remaining entries. `'discardDeliveries'` deletes them with the rest. Afterwards `snapshot` still reads the final snapshot from memory, and `start` and `send` throw `DurabilityDestroyedError`.
- **Keyed instances.** `instance(key)` is one more instance of the machine under a run-time key, with its own snapshot row, timers and live work and the same `start`, `send`, `snapshot` and `delete()`. A parent can keep one small machine per item without its own snapshot growing. `keys()` lists the stored ones, and `delete()` removes an instance's rows and stops its live work. Memory keeps only instances that have a row or a commit not yet known to stand, so reading an absent key, or deleting many instances, holds no memory. Keyed instances take the place of child machines, which the helper does not run.
- **Snapshots and versions.** The stored snapshot is XState's own persisted snapshot, as JSON: state value, context, history, pending timers and child actors with their input. It is written whole on every transition, so keep `context` small and keep bulk data in the application's own tables; a context or an input that is not JSON fails the event. The machine's `id` and `version` are stored with it. A snapshot stored by another version is passed to the machine config's synchronous `migrate(persisted, fromVersion)` when it is restored; XState's `machineVersions()` is asynchronous, so use it to migrate ahead of time, not here. An inline migration must preserve the pending timers and active child actor IDs. To change them, first use a transition in the old version to cancel the timers or stop the actors, then schedule the new work through a transition in the new version. An incompatible migration or unreadable snapshot throws `MachineSnapshotError` on access. During actor recovery the scheduler reports `durability.machine.restore_failed` with the instance key, retries that key after 15 seconds and continues with the other instances. A restored snapshot is not entered again: no entry action runs.
- **The alarm.** Timers arm the object's one alarm in the commit that writes them. A state with live work keeps the alarm no further than `alarmMinDelayMs` ahead, so live work started by a request is adopted by an alarm invocation, which then stays open while live work is running. If the object dies during it the platform delivers that alarm again, and the scheduler hands off before the wall-time limit as for any [long-running alarm call](#long-running-alarm-calls). While an invocation is open the platform delivers no other alarm, so a timer further away than `alarmMinDelayMs` fires when the invocation ends or hands off, unless the scheduler has `liveTimers`.
- **Observing.** `subscribe(listener)` calls `listener({ key, snapshot, previous, event })` in memory after each committed change, for example to derive a status from the state. `onLifecycleEvent` receives best-effort events with `entityKind: 'machine'`: `started`, `transition` (with `event`, `from`, `to`), `event_refused`, `done`, `deleted`, `rolled_back`, `timer_scheduled`, `timer_cancelled`, `timer_fired`, `actor_started` (with XState's `effectId`; `restore:…` for a restart), `actor_interrupted`, `actor_stopped` and `actor_error_unhandled`. They carry state values, names and ids, never context, input or output. `inspect` receives XState's own inspection events (`@xstate.transition`, `@xstate.actor`), which do carry snapshots and events; those of a transition arrive once its commit stands.
- **What it takes from `xstate/durable`, and what it leaves.** The helper drives XState's experimental `createDurable` execution, but only its synchronous half: XState computes each transition, names the effects and restores snapshots, and the helper carries the effects out itself, inside the commit or after it. It does not use the asynchronous `run` / `waitForEvent` / `executeEffects` loop, the checkpoint inbox or `executionId`. It does not run child machines, observables, step logic or remote children: an invoked actor of another kind fails the event with `MachineUnsupportedError`. `enq.step` inside async logic is rejected, because live work is not recorded. `enq.emit` fails with `MachineUnsupportedError`, because no actor is there to listen: use `subscribe` or stage a message.
- **Storage.** Three tables without secondary indexes: `durability_machines` holds one row per instance, `durability_machine_timers` one per pending timer, and `durability_machine_deletions` one per channel, written only by a `delete()` of an instance that a commit of the same turn changed, so that a rollback of both is noticed. A transition writes the snapshot row plus one row per timer it schedules or cancels; a refused event writes nothing; a timer that fires on a snapshot that no longer holds it only deletes its row.
- **Channels.** `channel` (default `default`) gives each helper its own machine, instances, timers and hooks on one scheduler. `DurabilityMachine.migrate(this.ctx, null)` removes the schema.

### Composing the machine and the outbox

The example above is the pattern. The machine decides and the outbox delivers:

1. An action stages a message with `stageSync`, inside the transition's commit, so the message exists exactly when the transition does. The action's `idempotencyKey()` is the entry's key.
2. An outbox in [queue mode](#queue-mode) delivers the channel's entries one at a time, in the order their transitions committed, and retries each with its own policy.
3. `onDelivered` and `onDeadLettered` run inside the commit that deletes the entry. The event the application sends the machine there is written with the settlement, or not at all.

- **The machine never waits for a delivery.** Staging is a row write. Retries, backoff and the dead letter belong to the outbox, and an outage of the payments service holds up neither the machine nor its live work.
- **The receiver may see a message twice; the machine sees its reply once.** Delivery is at least once: if the object stops between the delivery and the commit that settles it, the entry is delivered again, with the same key, and the receiver must deduplicate on it. The reply is not repeated, because the commit that deletes the entry is the one that sends the event. What can happen is that the machine has moved on meanwhile, for example because the order was cancelled: the reply then finds no transition and is refused, which leaves the settlement as the commit's only write. Make the reply an event that only the waiting state has a transition for.
- **Order.** A channel's entries are delivered in the order their transitions committed, across every instance of the machine that stages into it. Use one channel per receiver whose messages must stay in order.
- **Ending.** With `destroyOnDone: 'afterDeliveries'` a message the final transition staged is delivered before the object deletes its storage.

The typechecked [document review example](../../examples/document-review) composes a machine with an outbox in queue mode: a message with a reply, live work, a deadline and final states.

## Lifecycle metrics hook

Each helper accepts `onLifecycleEvent`, which receives compact events for registration or scheduling, attempt start and settlement, pre-invocation attempt exhaustion, and purges:

```ts
const durability = new Durability({
  context: this.ctx,
  handlers,
  onLifecycleEvent: (event) => recordDurabilityMetric(event),
});
```

The hook is best-effort and non-blocking, is not a durable journal, and may duplicate or drop events across crashes. Hook failures are reported to `console.error` and never change queue state. Returned promises are attached to `waitUntil` when the context exposes it.

Events are built to be safe to forward to shared telemetry sinks: they carry structural fields (entity kind, operation or alarm name, idempotency `id`, `generation`, `attempt`, `durationMs`, `nextAttemptAt`) and a normalized `error` of `{ name, message }` with no stack, but **no payloads and no handler results by default**. The `id` is the raw idempotency key you chose, so hash or drop it before exporting to a metrics backend if it is high-cardinality or sensitive. Because an event is emitted per attempt, retry, and purge, treat these as counters and durations rather than an audit trail.

To include a `completed` settlement's handler `result` — for example to bridge results to a WebSocket or cache — opt in with `includeResults: true`. Enable it only when every attached hook is trusted with result content, since results may contain sensitive data:

```ts
const durability = new Durability({
  context: this.ctx,
  handlers,
  includeResults: true,
  onLifecycleEvent: (event) => recordDurabilityMetric(event),
});
```

Further hooks attach after construction with `lifecycle(hook)`, which returns a function that detaches it. `Durability` hooks are typed per operation: a `completed` settlement carries the handler's `result` only when `includeResults` is enabled, so the field is typed as optional.

```ts
const detach = durability.lifecycle((event) => {
  if (
    event.type === 'attempt_settled' &&
    event.outcome === 'completed' &&
    event.result !== undefined
  ) {
    publish(event.operation, event.result);
  }
});
```

## Dev mode tracing

Define `__DURABILITY_DEV__` as `true` at build time to log every operation the package performs. Each entry is a structured `console.debug` object whose `event` starts with `durability.dev.`:

| `event`                                            | Logged for                                                                                                                                                                                                                      |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `durability.dev.call`                              | Each public method call on every helper, including the experimental outbox and semaphores, generated operation, alarm, and socket outbound methods, `memoize`, and fanout `ack`, `retry`, and `deadLetter`, with its arguments. |
| `durability.dev.call.return` / `.call.throw`       | The call's result or serialized error, linked to the call by `call`.                                                                                                                                                            |
| `durability.dev.storage`                           | Each storage method: transactions and alarm reads and writes, including those inside `transaction`.                                                                                                                             |
| `durability.dev.storage.return` / `.storage.throw` | The storage call's result or serialized error, linked by `call`.                                                                                                                                                                |
| `durability.dev.sql`                               | Each SQL statement, whitespace-compacted, with its bindings.                                                                                                                                                                    |
| `durability.dev.lifecycle`                         | Every lifecycle event, whether or not a hook is attached.                                                                                                                                                                       |
| `durability.dev.scheduler.early_alarm`             | An in-memory timer that runs due work before the physical alarm.                                                                                                                                                                |
| `durability.dev.socket.send` / `.socket.close`     | Each frame sent to a browser socket, and each socket closed for a protocol error.                                                                                                                                               |

Every entry carries `seq`, a process-wide counter that orders entries across interleaved async work, and `at`, the `Date.now()` reading when it was logged. A deterministic simulation that controls time, randomness, and scheduling gets a replayable transcript by collecting the entries in order, for example with `vi.spyOn(console, 'debug')`.

Set the flag with the bundler's `define`:

```jsonc
// wrangler.jsonc
{ "define": { "__DURABILITY_DEV__": "true" } }
```

```ts
// vite.config.ts or vitest.config.ts
export default defineConfig({
  define: { __DURABILITY_DEV__: 'true' },
});
```

Leave it undefined or define it as `false` in production. With `false`, the bundler drops the tracing code entirely; left undefined, each traced call costs one branch. Tracing logs payloads, results, and SQL bindings verbatim, so never enable it where those contain secrets. In this repository, `DURABILITY_DEV=1 pnpm --filter durability test` runs the test suite in dev mode.

## Browser sockets

`DurabilitySocket` lets browsers call a Durable Object and receive events from it over one hibernatable WebSocket. `inbound` handlers become callable methods on the client; `outbound` events become methods on the socket that push to every subscribed connection. Nothing outside `inbound` is reachable, and no result is broadcast unless an outbound method sends it.

```ts
import { DurableObject } from 'cloudflare:workers';
import {
  Durability,
  type DurableCall,
  type DurabilityLifecycleEvent,
} from 'durability';
import { DurabilitySocket, event, type SocketCall } from 'durability/socket';
import * as v from 'valibot';

const TodoSchema = v.object({
  id: v.string(),
  title: v.string(),
  done: v.boolean(),
});
type Todo = v.InferOutput<typeof TodoSchema>;
type Metadata = { userId: string };

export class TodoList extends DurableObject<Env> {
  private readonly todos = new Map<string, Todo>();

  readonly durability = new Durability({
    context: this.ctx,
    handlers: {
      createTodo: async ({ payload }: DurableCall<Todo>) => {
        this.todos.set(payload.id, payload);
        return payload;
      },
    },
    // Lifecycle events omit handler results unless this is set.
    includeResults: true,
  });

  readonly socket = new DurabilitySocket({
    context: this.ctx,
    inbound: {
      // Every handler validates its input; `list` takes none.
      list: { input: v.undefined(), handle: () => [...this.todos.values()] },
      // Here the handler is a durable operation.
      createTodo: {
        input: v.object({ id: v.string(), payload: TodoSchema }),
        handle: this.durability.createTodo,
      },
      toggle: {
        input: v.string(),
        handle: (id: string, call: SocketCall<Metadata>) => {
          const todo = this.todos.get(id);
          if (!todo) {
            throw new RangeError(`No todo "${id}" for ${call.metadata.userId}`);
          }
          todo.done = !todo.done;
          this.socket.updated(todo);
          return todo;
        },
      },
    },
    outbound: {
      created: event<Todo>(),
      updated: event<Todo>(),
      lifecycle: event<DurabilityLifecycleEvent>(),
    },
    metadata: (request): Metadata => ({
      userId: request.headers.get('x-user-id') ?? 'anonymous',
    }),
  });

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Push a durable operation's result to every subscriber once it has committed.
    this.durability.lifecycle((e) => {
      if (
        e.type === 'attempt_settled' &&
        e.outcome === 'completed' &&
        e.result !== undefined
      ) {
        this.socket.created(e.result);
      }
    });
    this.durability.lifecycle(this.socket.lifecycle);
  }

  fetch(request: Request) {
    return this.socket.fetch(request);
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    return this.socket.webSocketMessage(ws, message);
  }

  webSocketClose(ws: WebSocket) {
    this.socket.webSocketClose(ws);
  }

  alarm(info?: AlarmInvocationInfo) {
    return this.durability.alarm(info);
  }
}

// The Worker authenticates, then forwards the upgrade with trusted metadata.
export default {
  async fetch(request: Request, env: Env) {
    const listId = new URL(request.url).pathname.split('/').pop() ?? '';
    const userId = await authenticate(request);
    if (!userId) {
      return new Response('Unauthorized', { status: 401 });
    }
    const upgrade = new Request(request, {
      headers: { ...Object.fromEntries(request.headers), 'x-user-id': userId },
    });
    return env.TODO_LISTS.getByName(listId).fetch(upgrade);
  },
};
```

Every inbound handler is `{ input, handle }`, where `input` is any [Standard Schema](https://standardschema.dev) validator (zod, Valibot, ArkType, …) and `handle` receives the schema's output. A handler without a schema, or whose `handle` does not accept the schema's output, does not compile. A method that takes no input uses a schema for `undefined`, such as Valibot's `v.undefined()`, and the client calls it without arguments. Handlers receive `call.metadata`, the value `metadata(request)` returned at upgrade time; it is stored in the WebSocket attachment, so it survives hibernation. The fronting Worker is responsible for authentication and for routing the upgrade to the right object; the socket does no authorization of its own. `metadata` must be assignable to every `SocketCall<…>` annotation the handlers declare, and is required when any of them excludes `undefined`, so a handler never runs without the metadata it declares. A connection accepted before the socket had `metadata`, such as one from before the deploy that added it, carries none: its next frame closes it with code `1012` before reaching a handler, and the browser client reconnects with backoff so the new upgrade captures it.

Every outbound event is persisted to `durability_socket_events` with a sequence number before it is pushed. A reconnecting client subscribes from the last sequence it saw: events still within `retention` (default 1000) are replayed in order, otherwise the client is told to resync and should rebuild its state from an inbound snapshot call. Payloads must be JSON. Keep-alive pings are answered by the runtime through `setWebSocketAutoResponse`, so idle connections never wake the object. Frames over 1 MiB are rejected; malformed frames close the connection with code `4002`.

### Socket channels

Like the other helpers, `DurabilitySocket` takes a `channel` option, `default` unless given one, and each channel holds one socket per object. A library can bring its own socket into an object that already has one, even with the same method and event names:

```ts
readonly librarySocket = new DurabilitySocket({
  context: this.ctx,
  channel: 'durable-alerts',
  inbound: {
    list: { input: v.undefined(), handle: () => this.alerts.list() },
  },
  outbound: { updated: event<Alert>() },
});

fetch(request: Request) {
  // Which socket accepts an upgrade is up to the application.
  return new URL(request.url).pathname.endsWith('/alerts')
    ? this.librarySocket.fetch(request)
    : this.socket.fetch(request);
}

webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
  // Any socket routes a frame to the socket of the connection's channel.
  return this.socket.webSocketMessage(ws, message);
}
```

A connection belongs to the channel of the socket whose `fetch` accepted it; the channel is stored in its WebSocket attachment next to its metadata and subscriptions, so it survives hibernation. Its calls and subscriptions run only that socket's handlers, whichever socket the object's `webSocketMessage` delegates to, and an outbound method pushes only to its own channel's subscribers. Each channel numbers, retains, and replays its events independently, so one channel's traffic never trims another's history or makes its clients resync. Connections accepted before channels existed belong to `default`. A frame from a connection whose channel no socket attached, such as one a deploy removed, closes it with code `1011` and a `durability.socket.channel_missing` report; it never reaches another channel, and the channel's events are kept for when its socket attaches again. Attaching a second socket to a channel already in use throws. Events use the composite primary key `(channel, seq)`; existing events move to `default` with their sequence numbers. A schema downgrade refuses to discard non-default-channel events: revert those channels' sockets and delete their events first. The wire protocol and browser client are unchanged; point a client at the endpoint the application routes to that channel.

The browser client derives every method and event type from the socket:

```ts
import { DurabilitySocketClient, logging } from 'durability/client';
import type { TodoList } from '../worker'; // type-only: nothing from the Worker is bundled

const client = new DurabilitySocketClient<TodoList['socket']>({
  url: (listId) => `wss://example.com/lists/${listId}/ws`,
}).with(logging());

const conn = client.connect('personal');
const todos = await conn.rpc.list();
await conn.rpc.createTodo({
  id: crypto.randomUUID(),
  payload: { id: 'todo-1', title: 'Ship it', done: false },
});
await conn.rpc.toggle('todo-1');

conn.on.updated((todo) => render(todo));
conn.on.lifecycle((e) => {
  if (e.entityKind === 'operation' && e.type === 'attempt_settled') {
    markSettled(e.id);
  }
});
conn.on.resync(({ names }) => reload(names)); // first subscription, and after an unreplayable gap
conn.on.status((status) => showStatus(status)); // connecting | connected | disconnected | closed
conn.close();
```

`on.resync` reports the outbound events whose subscribers have no continuous history: every mapped name on their first subscription, newly added names on a live connection, and all names after an unreplayable gap. Rebuild the affected state from an inbound snapshot call; `@durability/tanstack-db` does this for collections.

Connections open lazily on the first call or subscription and reconnect with jittered exponential backoff. Calls queued before the socket opens are sent once; calls already sent when the connection drops reject with `SocketConnectionLostError` and are never replayed, because the server may have run them. Route retried mutations through `Durability` with a stable idempotency key rather than re-calling. Calls reject with `SocketTimeoutError` after `timeoutMs` (default 2 minutes). Server-side handler failures reject with `SocketRemoteError`, carrying the server error's `name` and `message`. `with(transform)` returns a new client that wraps every call; transforms receive `{ method, input, next }` and may replace the input.

`durability/client` imports nothing from `cloudflare:workers` and is typechecked against DOM types only. The complete, typechecked version of this example lives in [`examples/realtime-todos`](../../examples/realtime-todos).

## Tracking work (experimental)

Everything under `durability/experimental` may change or be removed in a minor release and is excluded from the semver guarantee of the root package. Pin an exact version when depending on it. Nothing from this entry point is reachable from `durability`, and it adds nothing to the public types of `Durability` or `DurabilityAlarms`.

`DurabilityTracker` lists records from several sources. Sources are keyed by names you choose; the key becomes each record's `source`.

```ts
import { DurabilityTracker } from 'durability/experimental';

export class ImageJobs extends DurableObject<Env> {
  // scheduler, durability, and alarms as above

  private readonly tracker = new DurabilityTracker({
    sources: { jobs: this.durability, alarms: this.alarms },
  });

  listWork(cursor?: string) {
    return this.tracker.list({ status: 'pending', limit: 50, cursor });
  }

  getWork(id: string) {
    return this.tracker.get('jobs', id);
  }
}
```

All three methods take the same query: `{ source, name, status, limit, cursor }`. `limit` defaults to 50 and is capped at 100. Pass `cursor` back with the same query to continue; it is present only while more records may follow. Sources are read one after another, so there is no ordering across sources.

- `list(query)` returns `{ items, cursor }`. Each item has `source`, `id`, `name`, `generation`, `createdAt`, and `state`, plus `get()`, which reads the latest state, and `wait({ timeoutMs })`, which resolves once the record is `completed` or `failed`, or returns the latest state after the timeout without polling storage. Both return `not_found` once the record is purged or its ID is reused for new work.
- `get(source, id)` returns one such handle, or `undefined`.
- `records(query)` returns `{ records, cursor }` with the same data and no functions.

Narrowing on `source` and `name` narrows `state.result` to that handler's result type. A pending operation or alarm also lists `state.memoized`, the keys its next attempt will [reuse](#memoize).

### Handles over RPC

Return handles from a Durable Object method. Over Workers RPC or [Cap'n Web](https://github.com/cloudflare/capnweb), the data fields are copied and `get` and `wait` become stubs, so a caller can wait without polling:

```ts
const { items } = await env.IMAGE_JOBS.getByName('jobs').listWork();
for (const item of items) {
  const result = await item.wait({ timeoutMs: 30_000 });
}
```

Workers RPC pipelining also lets a caller wait in the same round trip that returns the handle, for example `stub.getWork(id).wait({ timeoutMs })` when the method always returns a handle. Waiting is in memory: if a deployment, eviction, or disconnect interrupts it, get a new handle by ID and wait again. Stubs follow the RPC system's disposal rules; dispose them with `using` or let the request end.

### Records over sockets

`DurabilitySocket` frames are JSON, so functions do not survive the trip. Expose `records` as an inbound snapshot and push changes as outbound events, for example from a lifecycle hook:

```ts
readonly socket = new DurabilitySocket({
  context: this.ctx,
  inbound: {
    work: {
      input: v.object({ cursor: v.optional(v.string()) }),
      handle: (query) => this.tracker.records(query),
    },
  },
  outbound: { settled: event<DurabilityOperationEvent<typeof handlers>>() },
});
```

A complete two-object version, with push through `DurabilityFanout` and request/response through a pipelined `wait`, lives in [`examples/job-dashboard`](../../examples/job-dashboard).

### Sources

`Durability` lists every operation. `DurabilityAlarms` lists pending and failed occurrences only, because success deletes an occurrence; a waiter still sees `completed`. Rescheduling an alarm replaces its occurrence, so waiters on the old one receive `not_found`.

Any object implementing `TrackedSource` can be a source, for example work kept in the application's own table:

```ts
import type { TrackedSource } from 'durability/experimental';

type Approvals = { approval: { approvedBy: string } };

const approvals: TrackedSource<Approvals> = {
  get: async (id) => readApproval(id),
  list: async ({ limit, cursor, status, name }) =>
    listApprovals(limit, cursor, status, name),
  watch: (id, listener) => subscribeToApproval(id, listener),
};

new DurabilityTracker({ sources: { jobs: this.durability, approvals } });
```

- `get(id)` and `list(query)` return records with `id`, `name`, `generation`, `createdAt`, and `state`. Keep `generation` stable unless the ID is reused for new work.
- `state.status` is `pending`, `completed`, or `failed`. Express finer outcomes, such as a rejection, as `failed` with a specific `error.name`.
- `list` may return fewer than `limit` records together with a cursor. Omit the cursor at the end.
- `watch(id, listener)` is optional and returns an unsubscribe function. Call `listener()` after a record may have settled; pass the settled record when it can no longer be read. Without `watch`, `wait` reads again only at its timeout.

New members of `TrackedSource` are always optional, so a custom source keeps compiling across releases.

## Semaphore (experimental)

Everything under `durability/experimental/semaphore` may change or be removed in a minor release; pin an exact version when depending on it. It is a separate entry point from `durability/experimental` because its client resolves Durable Object namespaces through `cloudflare:workers`.

`DurabilitySemaphore` holds one concurrency limit — say, an account's maximum running jobs — inside an application-owned Durable Object, and hands permits to many client Durable Objects that queue work. Requests arriving within a round are allocated together in arrival order, so the oldest reported demand in that round gets priority. Groups (a workflow, a tenant) may carry their own ceiling under the shared limit.

```ts
import { DurableObject } from 'cloudflare:workers';
import { timeout } from '@durability/transforms';
import { DurabilityScheduler } from 'durability';
import {
  DurabilitySemaphore,
  type SemaphoreRequest,
} from 'durability/experimental/semaphore';

/** One instance per account; the account id is the semaphore key. */
export class AccountLimit extends DurableObject<Env> {
  private readonly scheduler = new DurabilityScheduler({ context: this.ctx });
  private readonly semaphore = new DurabilitySemaphore({
    scheduler: this.scheduler,
    limit: () => this.env.ACCOUNT_CONCURRENCY,
    groupLimit: (workflowId) => this.workflowLimits.get(workflowId),
  });

  permits(message: SemaphoreRequest) {
    return this.semaphore.handle(message);
  }

  override alarm(info?: AlarmInvocationInfo) {
    return this.scheduler.alarm(info);
  }
}

export const limits = DurabilitySemaphore.client({
  target: AccountLimit, // Vite injects exportName
  invoke: (stub, message) => stub.permits(message),
});

// From a client Durable Object:
const grant = await limits.with(timeout, 5_000).request(accountId, {
  type: 'request',
  v: 1,
  clientId: this.ctx.id.toString(),
  demand: [{ group: workflowId, count: queued, oldestAt: oldestEnqueuedAt }],
  grants: [{ grantId, claimed: 3, released: 1 }], // cumulative reports
});
```

- **Rounds.** `handle()` holds a request for up to `roundWaitMs` (default 1 second) so concurrent requests are allocated together, and runs rounds no closer than `roundPeriodMs` (default 2 seconds). The response's `nextRequestAt` tells the client when it may ask again.
- **Grants and reports.** Each `(client, group)` that receives permits gets a grant. Clients report `claimed` (permits actually used) and `released` (claimed permits returned) per grant as cumulative high-water marks, piggybacked on requests or sent with a `sync` message. Counts only move forward and are clamped to the grant, so lost, repeated, or reordered reports can never free capacity twice. Permits a client never claims within `grantTimeoutMs` (default 10 seconds) are reclaimed; a later claim is answered with the clamped count and `status: 'expired'`.
- **Blocked attribution.** Demand that stays queued is explained per group: `group_limit`, `limit`, `not_permitted` (`canGrant` returned false), or `limit_resolution_error` (`groupLimit` threw; the group fails closed).
- **Limits are live.** The holder resolves `limit` and `groupLimit` once per round. Lowering a limit does not cancel existing permits. The holder stops allocating new permits when the applicable ceiling is full.
- **Client side.** `DurabilitySemaphore.client()` has the same shape as `DurabilityRouting.client()`: the Vite plugin injects `exportName`, `namespace` is the escape hatch, and caller transforms such as `timeout` compose. The underlying `SemaphoreClient` is transport-independent and remembers each key's `nextRequestAt`.

`usage()` reports the limit, outstanding permits, lease footprint, and per-group usage. `DurabilitySemaphore.migrate(this.ctx, null)` removes the schema.

- **Pools.** One object can hold several limits: give each `DurabilitySemaphore` its own `channel` (default `default`) and expose each through its own RPC method, then build one `DurabilitySemaphore.client()` per method. Each pool sees only its own limit, groups, rounds, grants, leases, and lease provisioning; a report sent to the wrong pool is answered `not_found` and frees nothing. Attaching a second semaphore to a channel in use throws. Grants and leases of a pool no instance attached are kept, untouched, until it attaches again.
- **Client identity.** The holder counts a client as its `clientId` together with the optional `clientChannel` of the queue that sent the message, `default` when omitted. Two queues on one object may share a `clientId` and a pool: neither can claim, release, or settle the other's grants or leases, and each receives only its own lease updates. Default clients keep protocol version 1 and its original response shape. Named queues use version 2 with `clientChannel`; the holder echoes both the version and channel. Old holders reject version 2 before allocating permits, even if they previously understood channels and were downgraded while idle.

### Leases

Rounds cost a round trip per batch of admissions. For bursty arrivals, the holder can hand each `(client, group)` with queued demand a **lease**: a block of permits the client may draw locally, one per item, with no round trip. Where that capacity comes from is the `provisioning` mode:

```ts
new DurabilitySemaphore({
  scheduler,
  limit: 100,
  leases: {
    provisioning: { mode: 'strict' }, // leases share the limit with grants
    // provisioning: { mode: 'under', reserve: 20 },   // 20 of the 100 kept for leases; grants get 80
    // provisioning: { mode: 'over', extra: { ratio: 0.5 } }, // 50 more above the limit, for leases only
    permitsPerLease: 64,
    ttlMs: 30 * 60_000,
  },
});
```

- **`strict`** — grants and leases share the limit. Grants allocate first.
- **`under`** — leases reserve part of the limit. The reserve leaves at least one grant permit when the limit is positive.
- **`over`** — grants can use the limit and leases can use the extra allowance. The combined ceiling is `limit + extra`.

Absolute `reserve` and `extra` amounts must be non-negative safe integers. Fractional ratios are allowed: the holder multiplies by the current limit and rounds down. The result and the combined ceiling must be safe integers.

For local draws, choose `ttlMs` comfortably above 30 seconds plus delivery time. The queue stops drawing 30 seconds before expiry and returns unused permits if a lease arrives inside that margin, even on first delivery. Shorter lifetimes still work for direct protocol clients, but queues must rely on grants.

When the limit falls, existing grants and leases can temporarily exceed their new shares. The excess reduces what the other side can receive. For example, if the limit drops from three to two while two grants are outstanding, the holder cannot issue a new lease even if its reserve is unused. A client may still draw from a previously issued lease; those permits already count toward the ceiling.

Removing the `leases` option stops new leases, not accounting for existing ones. The holder counts their unreleased permits against both pool and group limits and answers the next report with a retirement notice. Keep the original clients reporting until they confirm how many permits they drew and release the rest. A silent client can leave capacity reserved indefinitely.

Leases are issued only to clients that report `leases` (both default and named queues do), to groups without their own limit unless `limitedGroups: 'withinGroupLimit'`, and only when the round has no report of undrawn permits for that client and group. A group's limit counts its grants and the footprint of its leases together, in every provisioning mode and including retired leases not yet confirmed, so the holder issues no new permits to a group at or above its limit. Each round shares the remaining lease budget equally among candidates, oldest demand first, up to `permitsPerLease`; with fewer permits left than candidates, the oldest get one each. When a round leaves demand unserved, the holder marks its replies `contended`, and each client returns the undrawn permits of leases in groups where it has nothing queued, so an idle lease cannot keep other clients waiting. A client that stops talking to the holder keeps its lease until `ttlMs`. Reports (`drawn`, `released` high-water marks) heartbeat a lease, and the queue reports a lease with permits in use at half its lifetime even when nothing else is happening, so long-running work keeps its permits counted; a lease unreported for `ttlMs` is retired rather than forgotten: its client may be cut off from the holder with work still running, so, like a claimed grant permit, its footprint stays counted until the client reports what it drew and released. The queue keeps reporting a stopped lease until the holder settles it. A report for an unknown lease is answered retired. While leasing is enabled, its reported live footprint, capped at `permitsPerLease`, is charged against that round; the report does not name a group, so no group limit is charged. On the client, a drawn permit is one-shot: releasing the item returns footprint to the holder but never makes the permit drawable again. The holder retires ineligible leases and can retire reported headroom after a limit reduction. Clients stop drawing when notified; the full footprint stays charged until confirmed.

### Queueing work in a client Durable Object

`DurabilitySemaphoreQueue` is the client half: it queues items per semaphore key in arrival order, drives the protocol above against the holder, and hands items to the application once a permit is confirmed. Claims and releases are published through an internal `DurabilityOutbox` channel as cumulative counts, so a crash or lost response never loses or double-counts a permit.

```ts
import { DurableObject } from 'cloudflare:workers';
import { timeout } from '@durability/transforms';
import { Durability, DurabilityScheduler } from 'durability';
import { DurabilitySemaphoreQueue } from 'durability/experimental/semaphore';

/** Many shards, each queueing jobs for many accounts. */
export class JobShard extends DurableObject<Env> {
  private readonly scheduler = new DurabilityScheduler({ context: this.ctx });
  private readonly jobs = new Durability({
    scheduler: this.scheduler,
    handlers: { run: (job: Job) => runJob(this.env, job) },
    // Return the permit as soon as the operation reaches a terminal state.
    onLifecycleEvent: (event) => {
      if (
        event.type === 'terminal' ||
        (event.type === 'attempt_settled' && event.outcome === 'completed')
      ) {
        return this.permits.release(event.id).then(() => undefined);
      }
    },
  });
  private readonly permits = new DurabilitySemaphoreQueue<Job>({
    scheduler: this.scheduler,
    clientId: this.ctx.id.toString(),
    server: limits.with(timeout, 5_000),
    admit: async (items) => {
      await Promise.all(
        items.map((item) => this.jobs.run({ id: item.id, payload: item.body }))
      );
    },
    // The hook above is best-effort; this check returns any permit it missed.
    finished: async (ids) => {
      const results = await Promise.all(
        ids.map((id) => this.jobs.run.getResult(id))
      );
      return ids.filter((_, index) => results[index]!.status !== 'pending');
    },
  });

  submit(job: Job) {
    return this.permits.enqueue([
      { id: job.id, key: job.accountId, group: job.workflowId, body: job },
    ]);
  }

  override alarm(info?: AlarmInvocationInfo) {
    return this.scheduler.alarm(info);
  }
}
```

- **States.** An item is `queued` until permits arrive, `claiming` while the holder confirms the claim, and `admitted` once `admit()` has been handed the item. Items drawn from a lease skip `claiming` and are admitted at once; `AdmittedItem.via` says which path admitted an item. `admit()` runs after the admission commits and is retried under `retries.delay` until it returns, so it must be idempotent on item ID. `release(id)` returns the permit; `cancel(id)` removes an item that is still `queued`.
- **Identity.** Use a stable, unique ID per job within a queue. Do not reuse a released ID for different work: a late `finished()` result or lifecycle release identifies the job by ID alone.
- **Releasing.** Call `release(id)` when the work ends, and pass `finished(ids)` so a release that never happens — a lifecycle hook is best-effort, a crash can come between the work ending and the call — does not hold the permit forever. The queue asks `finished` about each admitted item `finishedCheckMs` (default 60 seconds) after `admit()` returned, and again at that interval, releasing the ones it reports done. Without `finished`, a lost `release()` leaks the permit until the item is released by hand.
- **Requests.** Each key is asked at most once per `nextRequestAt`, with demand aggregated per group from the oldest queued items. A failed request, or one unanswered after `attemptTimeoutMs`, is retried with backoff. Items whose key already holds unclaimed permits — a grant sized for demand that was cancelled, say — are admitted without a request.
- **Batch limits.** Each request covers up to 100 groups from the oldest 200 queued items for the key, plus up to 200 grant reports and 200 lease reports. Larger sets rotate across successful rounds. The outbox also sends cumulative updates independently. If all 200 items stay blocked, later items can wait indefinitely.
- **Blocked attribution.** `status(id)` on a queued item carries the holder's most recent reason for that key and group (`limit`, `group_limit`, …); `blocked` lifecycle events report counts per group. Attribution is in-memory and best-effort.
- **Composition.** The queue shares the scheduler with everything else in the object and creates its own outbox channel on it: `durability.semaphore-queue` for the default queue, and the JSON tuple `["durability.semaphore-queue","<channel>"]` for a named one. Pass `DurabilitySemaphore.client()` as `server` — caller transforms apply to every request and sync.
- **Channels.** Several queues share one object through `channel` (default `default`); each channel holds one queue. Items, grants, keys, and leases are scoped to the queue, so two queues may use the same item IDs and keys. A named queue sends version-2 messages with `clientChannel`, so queues sharing a `clientId` stay apart at the holder; which holder pool a key reaches is still decided by `server`. Old version-1 holders reject these messages before allocating grants or leases. The queue checks the response version and channel before applying it: incompatible peers leave its items queued and its reports pending for retry. Upgrade holders before giving queues a channel. The default queue's wire format and outbox channel are unchanged. Records of a queue channel no instance attached are kept, untouched, until it attaches again.

`DurabilitySemaphoreQueue.migrate(this.ctx, null)` removes the queue schema. Upgrading moves existing grants, leases, items, keys, and pending reports to the default pool, client channel, and queue without changing their IDs; a schema downgrade refuses to run while any pool, client channel, or queue other than `default` has records. See the typechecked [account concurrency composition](../../examples/account-concurrency).

## Routing and fanout

A queue is a composition, not another exported abstraction. An application owns its DO class and attaches the capabilities it needs:

```ts
import { DurableObject } from 'cloudflare:workers';
import {
  DurabilityFanout,
  DurabilityScheduler,
  type FanoutInput,
  type StoredMessage,
} from 'durability';
import { DurabilityRouting } from 'durability/routing';

export class Mailbox extends DurableObject<Env> {
  private readonly scheduler = new DurabilityScheduler({ context: this.ctx });
  private readonly routing = new DurabilityRouting();
  private readonly fanout = new DurabilityFanout<Job>({
    scheduler: this.scheduler,
    routing: this.routing,
    targets: {
      consumer: { deliver: (messages) => this.env.CONSUMER.consume(messages) },
      archive: { storage: (message) => this.store('archive/', message) },
    },
    dlq: (message) => this.store('dead-letters/', message),
  });

  private async store(prefix: string, message: StoredMessage<Job>) {
    await this.env.ARCHIVE.put(
      `${prefix}${encodeURIComponent(message.id)}`,
      JSON.stringify(message),
      { onlyIf: { etagDoesNotMatch: '*' } }
    );
  }

  enqueue(messages: FanoutInput<Job>[]) {
    return this.fanout.enqueue(messages);
  }

  alarm(info?: AlarmInvocationInfo) {
    return this.scheduler.alarm(info);
  }
}

const routing = DurabilityRouting.client({
  target: Mailbox,
  invoke: (stub, messages: FanoutInput<Job>[]) => stub.enqueue(messages),
  sharding: (messages, context: { tenant?: string } | undefined) => ({
    shard: context?.tenant ?? messages[0]?.body.customerId ?? 'default',
    locationHint: 'weur',
  }),
});

const result = await routing.push([{ id: 'job:42', body: job }], {
  tenant: 'acme',
});
```

The application chooses the RPC method via `invoke`; routing does not know about messages or fanout. A single push selects one shard for the entire input. Static fanout target IDs identify independent delivery obligations; each accepted message snapshots its recipients. Targets added later do not receive old work, and a removed target's work remains durable with an error and backoff until that ID is restored. Target callbacks/storage references are fixed at capability construction.

Several fanouts share one scheduler and one set of tables, partitioned by `channel` (default `default`), so a library can attach its own fanout beside the application's. Target IDs, message IDs, and deduplication keys are independent in each channel, and each instance delivers, settles, memoizes, and counts `pendingDeliveries` only for its own channel, with its own targets, policies, `dlq`, and lifecycle hooks. Attaching two fanouts with the same channel to one scheduler throws. Deliveries of a channel no fanout attaches are retained and postponed, with a `durability.channel_missing` report, until that channel's fanout attaches again.

### Acceptance, not completion

`fanout.enqueue` accepts a message or batch and returns:

```ts
type EnqueueResult<T> =
  | { success: true; value: T; load: LoadSnapshot }
  | {
      success: false;
      error: { name: string; message: string };
      load: LoadSnapshot;
    };
```

Fanout's value is the message ID array; an application RPC can return its own value with the same envelope. Success means the entire batch and its target obligations were committed, not that consumers ran. Definite validation/conflict rejection returns `success: false` with no partial batch. Storage/commit uncertainty throws, as does an RPC transport failure: the caller must not infer non-acceptance. Routing never silently retries or switches shards on a failed call. The caller decides whether to retry on the same or a different shard.

`id` defaults to a UUID. `deduplicationKey` defaults to `id`; while a registration remains active, repeating that key with identical ID, payload, and recipient set does not redeliver acknowledged siblings. Reusing it for different work rejects the batch. After the final target settles, the message manifest is removed and the key may be reused. This is not permanent or cross-shard deduplication. Consumers must make side effects idempotent for at-least-once delivery.

### Load and adaptive routing

A snapshot contains `observedAt`, `windowMs: 60000`, and:

- `inbound`: instantaneous `inFlight`, rolling `completed`, and `averageProcessingMs` for enqueue calls through acceptance/rejection.
- `outbound`: the same metrics for target delivery attempts (one batch to one target is one attempt), plus exact durable `pendingDeliveries` counting outstanding message-target pairs.

Counts and averages share a rolling window with one-second buckets. No samples means `null`, not zero; telemetry resets on eviction while backlog survives. A DO cannot measure requests waiting in the platform before its handler starts. Snapshots are advisory, not capacity reservations or global metrics.

`sharding(input, context, observations)` can inspect recent per-shard snapshots. Caller context can contain arbitrary local values; it is not persisted or sent to consumers. A location hint influences initial shard placement, not existing DO placement.

Without custom sharding, routing starts with one shard, samples two candidate shard keys, and compares backlog followed by in-flight processing pressure. It widens under backlog pressure (`softBacklogLimit`, default 1000) and narrows slowly when observations are shallow. Observations expire and are bounded per isolate; this is a best-effort adaptive router, not a globally coordinated autoscaler. Stable-key sharding gives affinity; random routing does not guarantee ordering between separate pushes.

### Independent delivery

First deliveries are ordered by enqueue sequence per shard and target. Waiting retries do not block later first deliveries; completion order is not guaranteed. Each scheduler pass advances a bounded batch per target (`maxBatchSize`, default 10) with the shared concurrency pool. Different targets progress independently subject to that capacity.

Set `batchDelayMs` to hold first deliveries for up to that many milliseconds, so messages enqueued together reach the consumer as one batch instead of one call each. Each first attempt is rounded up to the next multiple of `batchDelayMs`, so messages enqueued within the same window become due at the same time. It delays delivery, not acceptance: `enqueue` still returns once the batch commits. Retries keep their policy delay.

Consumer callbacks may forward the batch to any ordinary WorkerEntrypoint RPC method. Messages include `id`, `deliveryId`, `target`, `body`, `attempt`, `enqueuedAt`, a [`memoize`](#memoize) scoped to that message and target, so a retried delivery reuses work an earlier attempt finished, and callable settlement capabilities:

- `ack()` settles this target only.
- `retry(10)` schedules eligibility after 10 ms, overriding the policy delay. It is not a real-time delivery guarantee.
- `deadLetter()` records durable terminal intent before writing to the DLQ. Exhaustion does the same automatically.
- Returning, throwing, or timing out leaves unsettled messages eligible for retry. A second or late settlement call rejects with `FanoutSettlementError`.

Each settlement call is an RPC back into the Durable Object plus a storage transaction. For consumers that only ever acknowledge the whole batch, set `ackOnReturn: true` on the target: when `deliver` returns without throwing, every message the consumer did not settle explicitly is acknowledged in one transaction, without a call per message. Explicit `retry()` and `deadLetter()` calls still apply, and a throw or timeout acknowledges nothing.

```ts
targets: {
  consumer: {
    deliver: (messages) => this.env.CONSUMER.consume(messages),
    ackOnReturn: true,
  },
},
batchDelayMs: 100,
```

Await settlement calls. Timed-out RPCs cannot be forcibly cancelled, so side effects may overlap later attempts. Storage targets automatically acknowledge successful writes; failed writes retry independently of consumer targets. Their write contract must be idempotent by the supplied delivery identity.

### DLQ storage and per-target redrive

Fanout only ever **writes** to storage, so a storage target and the `dlq` are both just a write function:

```ts
type MessageWrite<Body> = (message: StoredMessage<Body>) => Promise<void>;
```

No adapter class or storage interface ships with the library: R2, DO storage, D1, or an HTTP endpoint are all one callback. What separates an archive from a dead letter is the **role in the flow**, not the type — a storage target receives every message on the success path, while `dlq` receives only what a target gave up on. Both may write to the same bucket under different prefixes.

A stored entry carries `id` (unique per registration and target), `messageId`, `target`, `body`, `enqueuedAt`, `storedAt`, and `attempts`; only dead letters also carry `failure: { reason, error }`.

Two write invariants are the application's to uphold:

- **Key each entry by `id` and refuse to overwrite it.** `id` is stable across delivery attempts, so a retried write collapses onto the same entry (`onlyIf: { etagDoesNotMatch: '*' }` on R2) and a redrive deletes exactly what it re-enqueued. `attempts` and `storedAt` advance between attempts, so entries are not byte-identical.
- **Delete only after acceptance.** Reading entries back for replay or redrive is application policy, so nothing in the library lists or removes them.

Retention is likewise external: filter on `storedAt` when selecting entries to redrive, and configure a **lifecycle deletion rule** on the prefix (for example 30 days on a DLQ prefix, unbounded for an archive) for physical expiry. A failed dead-letter write retains the terminal intent with a 60-second backoff rather than redelivering to the consumer. Omitting `dlq` drops terminal deliveries: nothing could ever accept them, and retrying would keep the object awake indefinitely. The `terminal` lifecycle event still reports each one.

Redrive is explicit application code, not queue sugar. Walk your own storage, select what to replay, then enqueue only the failed target:

```ts
const result = await routing.push({
  messages: [
    { id: entry.messageId, body: entry.body, deduplicationKey: entry.id },
  ],
  options: { targets: [entry.target] },
});
if (result.success) {
  await dlq.remove(entry.id);
}
```

Here the application RPC forwards `messages` and `options` to `fanout.enqueue`. A fresh registration resets attempts; using the DLQ entry ID as the key avoids colliding with the original message's still-running siblings. Never remove an entry on rejection or transport uncertainty. A crash between re-enqueue and removal may still duplicate delivery.

### Transforms and build-time wiring

Routing uses the actual `@durability/transforms` runtime. For example, `routing.with(timeout, 5000).with(tenant, 'acme').push(input)` composes existing caller transforms. `tenant` is created with `defineTransform<RoutingSession<Input, Value, Context>, Context>().caller(...)`; context contributions shallow-merge, with transform fields overriding matching positional fields. An RPC timeout is not cancellation. Retrying a push may select a new shard, so choose stable keys when retry affinity matters.

`doTransforms` from `@durability/transforms/vite` maps `DurabilityRouting.client({ target: Mailbox, ... })` to its same-module exported class name and validates it against Wrangler. It injects `exportName`, not a generated DO or a magic application method. Without the plugin, set `exportName: 'Mailbox'` explicitly; `namespace: () => env.MAILBOXES` is an escape hatch for explicit or remote bindings.

Loopback namespaces need the application DO declared in Wrangler migrations (or the platform's supported class configuration), but no redundant DO binding block is needed. Consumer transport is explicitly wired by the application, such as a service binding or loopback entrypoint. See the typechecked [email queue composition](../../examples/email-queue).

## Outbox (experimental)

`DurabilityOutbox` is exported from `durability/experimental` and may change in a minor release; pin an exact version when depending on it.

`DurabilityOutbox` delivers what the application stages to something outside the object — a KV namespace, another Durable Object, an API — and keeps trying through failures and evictions. An entry is staged in the same transaction as the state it describes, so it exists exactly when that state does. Each channel delivers in one of two modes, chosen with `mode`:

|                          | `mode: 'replace'` (default)                   | `mode: 'queue'`                                                                                  |
| ------------------------ | --------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Delivers                 | the newest value of each key                  | every entry                                                                                      |
| Staging a key again      | replaces the value still pending              | writes nothing while the channel still holds the key's entry                                     |
| Your callback            | `publish(entries)`, a batch of due keys       | `deliver(entry)`, one entry at a time                                                            |
| Order                    | none between keys                             | first in, first out across the channel; the oldest entry is retried before the next is delivered |
| Retries                  | until acknowledged, without a limit           | `retries.maxAttempts` (default 5), then the entry is dead-lettered and the next one moves        |
| Receiver deduplicates on | `(key, version)`, keeping the highest version | `entry.key`                                                                                      |
| Outcome                  | none                                          | `onDelivered` and `onDeadLettered`, in the commit that settles the entry                         |
| `stage()` returns        | the value's version                           | the entry's position in its channel                                                              |
| Rows written by a stage  | 2                                             | 1                                                                                                |

Use replace mode when consumers need the current state and not every change: an index, a cache, a read model, a status. Use queue mode when every message matters and so does their order: commands, notifications, events for another service, the messages of a [state machine](#composing-the-machine-and-the-outbox). To deliver to several consumers, use `DurabilityFanout`.

Both modes share the rest:

- **Atomic with application state.** `stage(key, value)` inside `ctx.storage.transaction()` commits or rolls back with the application's writes, and [`stageSync(key, value)`](#staging-synchronously) does so inside a synchronous transaction.
- **Channels.** Several outboxes share one scheduler and one set of tables, partitioned by `channel` (default `default`). Each channel has one mode and its own callback, holds its own keys, and is delivered independently of the others. Attaching two outboxes with the same channel to one scheduler throws, whichever their modes. Entries of a channel no outbox attaches are retained until one does, with a `durability.channel_missing` report. Entries belong to the mode they were staged under: a channel that changes its `mode` while it holds entries leaves them stored and undelivered until an outbox of the former mode attaches to it again.
- **Options of one mode.** `publish`, `maxBatchSize` and `batchDelayMs` belong to replace mode; `deliver`, `onDelivered`, `onDeadLettered` and `retries.maxAttempts` belong to queue mode. An option of the other mode is a type error, and throws when the outbox is constructed.
- **Attempts.** `attemptTimeoutMs` (default 60 seconds) bounds one `publish` or `deliver` call. `retries.delay(attempt)` sets the delay after a failed attempt (default: jittered exponential capped at 5 minutes); a policy that throws or returns no usable delay falls back to 60 seconds.
- **Lifecycle events.** An entry emits `registered`, `attempt_started` and `attempt_settled` with `entityKind: 'outbox_entry'`, its `channel` and the channel's `mode`, the key as `id`, and the number `stage()` returned as `generation`. Only queue mode settles an attempt as `failed`, when it dead-letters the entry.
- **Destroying the object.** Once `scheduler.destroy()` begins, `stage` rejects and `stageSync` throws `DurabilityDestroyedError`. The scheduler waits for a `publish` or `deliver` call in flight, up to its `waitMs`, and starts no other. A `deliver` call still running then has its signal aborted with `DurabilityDestroyedError`. A call that returns later writes nothing.

`DurabilityOutbox.migrate(this.ctx, null)` removes the schema of both modes.

### Replace mode

Replace mode publishes the newest state of a key and keeps retrying until the sink accepts it. Restaging a key before it is published replaces the pending version, so superseded versions may never be sent.

```ts
import { DurableObject } from 'cloudflare:workers';
import { DurabilityScheduler } from 'durability';
import { DurabilityOutbox } from 'durability/experimental';

type Topology = { workflowId: string; steps: string[] };

export class Account extends DurableObject<Env> {
  private readonly scheduler = new DurabilityScheduler({ context: this.ctx });
  private readonly topology = new DurabilityOutbox<Topology>({
    scheduler: this.scheduler,
    channel: 'topology',
    // The sink keeps the highest version it has seen per key, so a slow
    // publication of an older version can never overwrite a newer one.
    publish: async (entries) => {
      const results = await this.env.TOPOLOGY_INDEX.replace(
        entries.map(({ key, version, value }) => ({ key, version, value }))
      );
      // Returning acknowledges every entry not marked for retry.
      for (const [index, result] of results.entries()) {
        if (!result.ok) {
          entries[index]!.retry();
        }
      }
    },
  });

  async saveTopology(topology: Topology) {
    await this.ctx.storage.transaction(async () => {
      this.ctx.storage.sql.exec(
        'INSERT OR REPLACE INTO topologies (id, body) VALUES (?, ?)',
        topology.workflowId,
        JSON.stringify(topology)
      );
      await this.topology.stage(topology.workflowId, topology);
    });
  }

  override alarm(info?: AlarmInvocationInfo) {
    return this.scheduler.alarm(info);
  }
}
```

- **Versions.** Every `stage()` returns a version that is monotonic across the whole object, including after acknowledged entries are deleted. Sinks must be idempotent on `(key, version)` and keep the highest version they have seen: a slow publication of an older version can land after a newer one. A plain `KV.put` cannot do this; compare versions in a Durable Object, a transactional store, or a conditional write.
- **Acknowledgement.** `publish` returning acknowledges every entry not marked with `entry.retry(delayMs?)`; throwing or exceeding `attemptTimeoutMs` retries the whole batch. Acknowledging a version deletes the entry only if it is still the newest, so an in-flight publication can never discard a later stage.
- **Retries never give up.** Dropping the newest state would leave the sink stale forever, so there is no attempt limit or dead-letter queue; only `retries.delay` is configurable.
- **Batching.** `maxBatchSize` (default 50) bounds one `publish` call. `batchDelayMs` rounds first publication up to the next multiple of the delay, so stages within one window coalesce into a batch; a stage landing exactly on a boundary is due immediately.
- **Rows written.** Each key's pending value is one row of `durability_outbox`, a `WITHOUT ROWID` table with no secondary index. A stage writes 2 rows, the entry and the object's version counter; a claim, a retry and an acknowledgement write 1 row each.

### Queue mode

Queue mode delivers every entry of a channel, in the order the entries were staged, and hands each outcome back to the application in the commit that settles it.

```ts
import { DurableObject } from 'cloudflare:workers';
import { DurabilityScheduler, NonRetryableError } from 'durability';
import { DurabilityOutbox } from 'durability/experimental';

type ShipmentEvent = { orderId: string; status: 'packed' | 'shipped' };
type Receipt = { notificationId: string };

export class Order extends DurableObject<Env> {
  private readonly scheduler = new DurabilityScheduler({ context: this.ctx });
  private readonly notifications = new DurabilityOutbox<ShipmentEvent, Receipt>(
    {
      scheduler: this.scheduler,
      channel: 'shipment-notifications',
      mode: 'queue',
      // The service deduplicates on the entry's key, so a redelivery after an
      // eviction notifies the customer once.
      deliver: async ({ key, value, signal }) => {
        const response = await fetch('https://notify.example.com/events', {
          method: 'POST',
          headers: { 'Idempotency-Key': key },
          body: JSON.stringify(value),
          signal,
        });

        if (response.status === 422) {
          throw new NonRetryableError(await response.text());
        }

        if (!response.ok) {
          throw new Error(`Notification failed with ${response.status}`);
        }

        return response.json<Receipt>();
      },
      // Runs in the commit that deletes the entry.
      onDelivered: ({ value }, receipt) => {
        this.ctx.storage.sql.exec(
          'UPDATE shipments SET notification_id = ? WHERE order_id = ?',
          receipt.notificationId,
          value.orderId
        );
      },
      onDeadLettered: ({ value }, error) => {
        this.ctx.storage.sql.exec(
          'INSERT INTO failed_notifications (order_id, error) VALUES (?, ?)',
          value.orderId,
          error.message
        );
      },
    }
  );

  ship(orderId: string) {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "UPDATE shipments SET status = 'shipped' WHERE order_id = ?",
        orderId
      );
      this.notifications.stageSync(`${orderId}:shipped`, {
        orderId,
        status: 'shipped',
      });
    });
  }

  override alarm(info?: AlarmInvocationInfo) {
    return this.scheduler.alarm(info);
  }
}
```

- **Every entry, in order.** `stage(key, value)` and `stageSync(key, value)` append an entry to the channel; entries are never merged or replaced. `deliver` is called for the oldest entry of the channel only, one at a time: the next waits until it is delivered or dead-lettered. They return the entry's position, which orders the entries the channel holds; a channel that empties starts again at 1.
- **Keys.** The key is the entry's identity, and what the receiver deduplicates on. It can be a key the application already has, such as [`idempotencyKey()`](#durable-state-machines-experimental) of the machine action that stages the entry. Staging a key again while the channel still holds its entry, queued, being delivered or waiting for a retry, writes nothing and returns the position of that entry; the value of the second call is not looked at. The channel holds a key until its entry is delivered or dead-lettered and no longer: staging it after that appends a new entry, which the receiver sees as a repeat of the key.
- **At least once.** The receiver can get an entry more than once, always under the same `entry.key`. `entry.attempt` is the failed attempts recorded so far plus one; starting an attempt writes nothing, so an attempt cut short by an eviction repeats its number. `entry.signal` is aborted when the attempt exceeds `attemptTimeoutMs`.
- **Retries and dead letters.** `retries` takes the library's retry options (default 5 attempts). A `NonRetryableError` fails the entry at once, and a `RetryAfterError` sets a floor on the next delay. An entry that fails for good is deleted and handed to `onDeadLettered`, or reported as `durability.outbox.dead_lettered` without one, and the entries behind it move on.
- **Replies.** `onDelivered(entry, reply)` and `onDeadLettered(entry, error)` run synchronously inside the commit that deletes the entry, so whatever they write, the application's own rows or another helper's synchronous `send`, commits with the settlement or not at all. They must not return a promise. A throw rolls the settlement back and is reported as `durability.outbox.settle_failed`, and the entry is delivered again after 15 seconds. The receiver can therefore get an entry twice while its reply is applied once: if the object stops between the delivery and that commit, nothing of the reply was written, and the entry is delivered again.
- **Rows written.** Each entry is one row of `durability_outbox_queue`, keyed by channel and position, with no secondary index. A stage, a failed attempt and a settlement write 1 row each, and starting an attempt writes nothing. No index is kept for keys either: a stage looks its key up among the entries the channel holds, which are few unless deliveries fall behind.

### Staging synchronously

`stageSync(key, value)` stages in a synchronous commit that joins the caller's: inside `ctx.storage.transactionSync()`, as `ship` does above, or inside another helper's synchronous commit, such as a `DurabilityMachine` action. The entry and its alarm commit with the caller's writes, and delivery starts from memory without waiting for the alarm. If the caller's transaction throws, nothing is left: no row, the alarm as it was, and no `registered` lifecycle event, which is emitted only once the entry is known to be stored. Inside `ctx.storage.transaction()`, use `stage()`.

## Shard topology (experimental)

`DurabilityTopology` is for work spread over several Durable Objects (shards) whose membership changes over time, where something else needs to reach them: a router picking a shard for a write, a reader querying every shard, or a coordinator pushing configuration to all of them. It lives in `durability/experimental`, so pin an exact version.

One coordinator Durable Object holds each group. It is the only thing that can change or publish that group. Readers never call it: they read the snapshot it published.

```ts
import {
  DurabilityTopology,
  type TopologyStateUpdate,
} from 'durability/experimental';

export class Coordinator extends DurableObject<Env> {
  private readonly scheduler = new DurabilityScheduler({ context: this.ctx });
  private readonly topology = new DurabilityTopology({
    scheduler: this.scheduler,
    publish: {
      write: async (snapshot, encoded) => {
        await this.env.TOPOLOGY.put(`topology/${snapshot.group}`, encoded);
      },
      delete: (group) => this.env.TOPOLOGY.delete(`topology/${group}`),
    },
    states: {
      limits: {
        deliver: (member, update: TopologyStateUpdate<Limits>) =>
          this.env.SHARDS.getByName(member.id).applyLimits(update),
      },
    },
  });

  createTenant(tenant: string, limits: Limits) {
    return this.topology.update(tenant, () => ({
      members: [0, 1, 2].map((n) => ({
        id: `${tenant}-${n}`,
        state: 'active' as const,
      })),
      states: { limits },
    }));
  }

  retireShard(tenant: string, shard: string) {
    return this.topology.update(tenant, ({ members }) => ({
      members: [
        ...members.map((m) =>
          m.id === shard ? { ...m, state: 'draining' as const } : m
        ),
        { id: `${tenant}-${members.length}`, state: 'active' },
      ],
    }));
  }

  deleteTenant(tenant: string) {
    return this.topology.delete(tenant);
  }

  alarm(info?: AlarmInvocationInfo) {
    return this.scheduler.alarm(info);
  }
}
```

The coordinator has three methods:

- `update(group, next)` runs `next(current)` inside one storage transaction and commits its draft, staging publication and deliveries in the same transaction. `current` holds the members and the current state values. The draft can set `members`, `states`, or both, and `next` must return synchronously, so nothing interleaves between reading and writing. Membership changes bump the group's `version`; unchanged drafts do not. After the commit, one publish is attempted: `published: false` means the snapshot is not yet final in the store, because the write failed or an older write may still land over it. The change is committed either way, and the outbox keeps going until it is. An empty member list is rejected; use `delete`.
- `delete(group)` drops the members and state values, cancels pending syncs, and asks the publisher to delete the snapshot. Versions keep counting, so a recreated group is newer than anything a reader cached.
- `snapshot(group)` reads the group inside the coordinator. It is not a lookup path for other Workers.

An `active` member is in the write set and the read set. A `draining` member is only in the read set: it receives no new work but still holds data, so queries must still reach it. Members leave the read set only when a draft omits them.

### When to use it

Topology is for when something needs the list of shards. A shard that only does work when a caller reaches it, and only talks to a coordinator whose name it can derive, does not need one: create it on demand.

| Need                                                                                                                               | Use                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| A shard does work when a caller sends it something                                                                                 | Nothing: address it by name, for example with `DurabilityRouting`                        |
| A shard asks a central object for something it needs, such as permits or capacity                                                  | `DurabilitySemaphore`: shards pull, and the holder learns about them from their requests |
| A caller must pick among a group's current shards                                                                                  | Topology membership                                                                      |
| A reader must reach every shard that may hold data                                                                                 | Topology membership, including `draining` members                                        |
| Every shard must hold the same data before any caller reaches it, such as schedules it runs by itself or configuration it enforces | A topology state channel                                                                 |

A state channel sends one value to every member in its role. Values that differ per shard, or that must be accounted for in both directions (granted, used, returned), do not fit it; that is the semaphore's model.

A shard created on demand can still join its group, so readers can find it later: its first request can call the coordinator, which adds it with one `update`. Only do this when a reader needs it.

### Publishing

`publish.write` receives the snapshot and an `encoded` string. Store `encoded` as is; it is the only format the client reads, and no encoder is exported, so only the coordinator can produce one. It carries the coordinator's Durable Object ID, because versions only compare within one coordinator: if a group moves to another coordinator, its versions start over, and readers accept the new snapshot. Publication runs on a `DurabilityOutbox` channel (`durability.topology`) keyed by group, so it shares the outbox's guarantees: only the newest snapshot of a group is pending, publish calls for the channel run one at a time, and attempts never stop (`retries.delay` controls backoff). The outbox expects sinks to keep the highest version, which a plain `KV.put` cannot, so the topology closes that gap itself, durably:

- Every write is recorded in storage before it starts and forgotten once it settles.
- A record that outlives its write, because the write timed out or the object was evicted mid-write, means an older snapshot may still land. A newer write is then not acknowledged until that record's landing deadline has passed, and is written again at that point.
- An abandoned write that settles while the object is still running restages the latest snapshot immediately.

The landing deadline is the write's start plus `attemptTimeoutMs` plus five minutes. A write that lands later than that can still overwrite a newer snapshot until the next change; only a sink that keeps the highest version avoids that bound. `attemptTimeoutMs` bounds one write.

### State channels

Each entry in `states` is a channel whose latest value every member converges to. `members: 'write'` (the default) reaches active members; `'read'` reaches draining members too. Setting a value delivers it to every member in the role. A member that enters the role receives the current value in the same transaction that added it, so a new shard never starts with an old value. A member that leaves the role has its pending delivery discarded; one already in flight may still arrive. Each channel is its own outbox channel (`durability.topology.<name>`) keyed by group and member, so every member is retried independently; `attemptTimeoutMs` bounds one delivery, and a member that hangs holds up the rest of its batch only until then. Setting a channel to the value it already has delivers nothing.

Only the latest value is delivered, and a timed-out delivery may still arrive after a newer one. `version` is the outbox version, which only increases. Apply an update only when it is newer than the last one applied, in the same transaction:

```ts
applyLimits(update: TopologyStateUpdate<Limits>) {
  this.ctx.storage.transactionSync(() => {
    const applied = this.ctx.storage.kv.get<number>('limits:version') ?? 0;
    if (update.version <= applied) {
      return;
    }
    this.ctx.storage.kv.put('limits', update.value);
    this.ctx.storage.kv.put('limits:version', update.version);
  });
}
```

`onLifecycleEvent` receives the outbox events of those channels: `channel` names the publication or state channel, and `id` is the group, or `[group, member]` as JSON for a delivery.

### Instance channels

A `channel` option, `default` unless given one, lets several topologies share one coordinator and scheduler, for example an application's and a library's. Each channel holds one instance, with its own groups, state values, versions, publisher, and `deliver` callbacks: the same group and state names in two channels are unrelated groups, and deleting or updating one leaves the other alone. Constructing a second topology on a channel already in use throws `DurabilityTopology for channel "library" is already attached to this scheduler`, with or without a publisher.

```ts
private readonly libraryTopology = new DurabilityTopology({
  scheduler: this.scheduler,
  channel: 'library',
  publish: {
    write: async (snapshot, encoded) => {
      await this.env.TOPOLOGY.put(`library/${snapshot.group}`, encoded);
    },
    delete: (group) => this.env.TOPOLOGY.delete(`library/${group}`),
  },
});
```

Snapshots do not name the instance channel, and both instances record the same coordinator, so instances sharing one read store must publish under different keys, as above. The default instance keeps the outbox channels `durability.topology` and `durability.topology.<state>`; any other instance uses `["durability.topology", <channel>, "publication"]` and `["durability.topology", <channel>, "state", <state>]` as JSON, so no two instances or states can share an outbox channel, whatever their names contain. Pending publications and deliveries of an instance no longer constructed are kept and postponed, never handed to another instance. Groups, states, and write records are keyed by `owner_channel` plus their existing keys; existing rows migrate to `default` unchanged. A schema downgrade refuses to drop rows of other instance channels, including the tombstones `delete` leaves behind: delete those rows explicitly before rolling back.

### Reading

Stateless Workers read through a client. It has one method:

```ts
const topology = DurabilityTopology.client({
  read: (tenant) => env.TOPOLOGY.get(`topology/${tenant}`),
});

const { members } = await topology.get(tenant);
const writable = members.filter((member) => member.state === 'active');
const shard = writable[Math.floor(Math.random() * writable.length)];
```

Routing, querying every member, and resolving stubs are ordinary code over `members`.

The client caches each group in the isolate for `ttlMs` (default 30 seconds, jittered by ±20%), shares one read between concurrent callers, and never replaces a snapshot with an older version from the same coordinator. A missing or failed read is remembered for `negativeTtlMs` (default 5 seconds). Reads time out after `readTimeoutMs` (default 1 second).

When the published copy is missing, invalid, slow, or the read throws, `get` throws `TopologyUnavailableError` with a `reason`. Every fallback is opt-in, and they run in this order:

1. `staleIfErrorMs` serves this isolate's last good snapshot for that long after it expired. It never applies to a missing group.
2. `seed(group)` derives members locally, without I/O.
3. `fallback(group, reason)` is application code and is not cached.

The client never contacts the coordinator. Wiring `fallback` to it moves every reader onto one Durable Object at the moment the read store is struggling, so prefer failing or serving stale. `onFallback` reports each fallback and its source.

## Retained log

Fanout deletes a record once every target settles it, which is what a work queue wants. A log wants the opposite: records are **retained** so a consumer can rewind, a new consumer can start from the beginning, and several consumers can read the same history at different speeds. `DurabilityLog` is that second shape, and it attaches to the same scheduler.

```ts
import { DurabilityLog, DurabilityScheduler, type LogRecord } from 'durability';

export class Partition extends DurableObject<Env> {
  private readonly scheduler = new DurabilityScheduler({ context: this.ctx });
  private readonly log = new DurabilityLog<Event>({
    scheduler: this.scheduler,
    retention: {
      maxAgeMs: 7 * 24 * 60 * 60 * 1_000,
      maxRecords: 100_000,
      maxBytes: 512 * 1024 * 1024,
    },
    // Flushed records stay readable: `write` returns a locator the log keeps,
    // and `read` hands the segment back when a consumer asks for it.
    cold: {
      write: async ({ channel = 'default', records, firstOffset }) => {
        const locator = `segment/${this.ctx.id}/${encodeURIComponent(channel)}/${firstOffset}`;
        await this.env.COLD.put(locator, JSON.stringify(records), {
          onlyIf: { etagDoesNotMatch: '*' },
        });
        return locator;
      },
      read: async (locator) => {
        const stored = await this.env.COLD.get(locator);
        return stored ? await stored.json<LogRecord<Event>[]>() : undefined;
      },
    },
  });

  append(events: Event[]) {
    return this.log.append(events.map((body) => ({ body })));
  }
}
```

`append` mirrors `enqueue`: the batch commits atomically, definite input rejections return `success: false`, and storage or commit uncertainty throws. It returns each record's **offset** in input order. Passing a `key` makes an append idempotent — re-appending an existing key returns its original offset and consumes no new one — so a producer that retries after an uncertain commit does not duplicate records.

A record's body may serialize to more than one SQLite value holds (a Durable Object refuses a string of 2 MB or more). A payload over 1 MiB of UTF-8 is stored in 1 MiB parts and reassembled when read, so it is still one record with one offset, and byte budgets count its whole payload. What bounds a record is the RPC message that carries it to the object and the memory that holds it.

Consumers **pull** and own their position:

```ts
const from = (await log.cursor('search')) ?? (await log.bounds()).oldestOffset;
const page = await log.read({ from, limit: 100 });
await index(page.records);
await log.commit('search', page.nextOffset);
```

`commit` only ever advances, so a late or duplicated commit cannot rewind a cursor. Cursors are independent: `log.cursors()` returns every consumer's position, and `log.load()` reports the furthest-behind cursor as backlog so routing can weigh partitions by consumer lag rather than by queue depth.

`read` returns at most `limit` records. Pass `maxBytes` as well to bound a page by payload bytes, counted as `retention.maxBytes` counts them, so a consumer never loads more than it can hold: the page stops before the record that would exceed the budget, always holds at least one record, and `nextOffset` is where it stopped. For records in the object the budget is decided from stored sizes before any payload is loaded. A read that reaches the cold tier loads a whole segment, at most 64 MiB of payload or one larger record, and then applies the budget.

### Retention is not acknowledgement

Records leave through `trim()`, which enforces `maxAgeMs` and `maxRecords`, oldest first. Retention is deliberately not automatic, because no capability should schedule work an application did not ask for. A `DurabilityAlarms` handler is the composition that gives it a schedule, and it keeps `alarm()` a pure delegation:

```ts
private readonly alarms = new DurabilityAlarms({
  scheduler: this.scheduler,
  handlers: {
    compact: async () => {
      await this.log.trim();
    },
  },
});

alarm(info?: AlarmInvocationInfo) {
  return this.scheduler.alarm(info);
}
```

`maxBytes` is the budget that actually matters, because a Durable Object holds a hot window rather than an unbounded log. It counts payload bytes held in the object and is capped at `maxLogBytes` (1 GiB), leaving room for the other capabilities sharing that object's storage.

### Flushing to cold storage, and reading it back

Retention has two possible destinations. Without `cold`, expiring records are **deleted**. With `cold`, they are **flushed** and stay readable:

```ts
type LogColdStorage<Body> = {
  write(segment: LogSegment<Body>): Promise<string>;
  read(locator: string): Promise<LogRecord<Body>[] | undefined>;
};
```

`write` receives one contiguous run of records, oldest first, with the log's `channel`, and returns a locator — any string identifying where the segment went. The log records the run's first and last offsets durably **before** calling `write`, then stores the locator in a durable segment index, deletes the records, and clears the recorded run in one transaction, so a crash at any point leaves either the records in the object or a written, readable segment, never records pointing nowhere. A failed write propagates with the records still in the object, so configured storage cannot be skipped. Writes are at-least-once, but a retried write for a given first offset always carries the same records — whether the earlier write failed, lost its response, or the object restarted, and however many records were appended since — so key segments by first offset and refuse to overwrite. Each segment holds at most 64 MiB of payload, or a single record when that record alone is larger, so a flush never loads more than that at once; the recorded run is that capped batch.

`read` is what makes a flush **rehydratable**. A consumer reading a flushed offset gets its records back transparently, so falling behind the hot window is no longer fatal; `bounds()` reports `oldestOffset` (oldest readable, including flushed segments) alongside `hotOffset` (lowest offset still in the object). Cold reads cost a round trip and open input gates, so they serve only consumers that fell behind — never the hot path.

External storage expires on its own schedule, so mirror a lifecycle rule with `forgetColdBefore(offset)` to drop stale index entries. Returning `undefined` from `read` is also honoured: a segment the index outlived surfaces as truncation rather than a silent gap.

Retention still **ignores cursors**, exactly as a log should: a consumer slower than everything readable loses records. It learns loudly rather than silently skipping, because reading below the oldest readable offset throws `LogTruncatedError` carrying `requestedOffset` and `oldestOffset`. Leased consumers learn the same way: when a range awaiting redelivery (nacked or expired) was trimmed, `lease()` throws `LogTruncatedError` once, drops the trimmed offsets from the range, and the next call carries on from what is still retained. A leased consumer's cursor moves past offsets trimmed before anyone leased them. Compare `bounds()` against a cursor to detect the risk before it happens.

A caller that knows no consumer will read below an offset again can free those records at once with `discardBefore(offset, limit?)`, which deletes the oldest records the object still holds below `offset`, at most `limit` per call, and returns how many. They are not handed to cold storage. The log does not check cursors here either, and the deduplication keys of the deleted records are free again, so keep records for as long as a repeated append must still be recognised.

### Leases for parallel consumers

`read` plus `commit` is enough for one worker per consumer. It is **not** enough when two pollers share a consumer name: both read the same page and both process it. Leases close that gap.

```ts
const lease = await log.lease('search', 100);
if (lease) {
  try {
    await index(lease.records);
    await log.ack('search', lease.batchId);
  } catch {
    await log.nack('search', lease.batchId);
  }
}
```

`lease` claims a range of offsets durably **before** returning the records, so a second caller gets the next range or `undefined` rather than the same offsets. That holds for overlapping calls too, including ones that read a flushed range from cold storage: the transaction that records the range first checks that no other call took those offsets or the last free slot meanwhile, and selects again if one did. `undefined` means nothing is available right now — the consumer is at `maxParallelism`, the log has no unleased records, or other calls kept taking the ranges this one selected — so treat it as a signal to back off.

`lease(consumer, limit, { maxBytes })` bounds a new range by payload bytes the same way and ends the range at the last record returned, so `ack` and `nack` cover exactly those records. A redelivered range keeps the offsets it was first leased with.

A range is held until it is acked, nacked, or its lease expires after `leaseMs`. Redelivery always issues a **fresh `batchId`**, which fences the previous holder: its `ack` throws `LogLeaseError` rather than committing a range someone else now owns. Double settlement throws for the same reason, and so does an `ack` or `nack` naming a consumer other than the one holding the batch, which leaves the range untouched.

`maxParallelism` lets one consumer hold several ranges at once, and `ack` commits only over an **unbroken run** of settled ranges starting at the cursor. Acking a later range while an earlier one is still in flight advances nothing, so parallelism never skips offsets. Leases are durable, so eviction mid-flight does not release a range early, and a range that retention flushed while it was held is rehydrated on redelivery.

A range that keeps failing would be redelivered forever. `maxAttempts` bounds that, but only together with `onPoison`: without somewhere to send the records, blocking the consumer beats silently dropping them. With both set, an exhausted range is marked skipped — durably, before the callback runs, so a failing handler cannot resurrect it — and the commit then runs over it like an acked one.

Leases are opt-in. Without the `leases` option no lease tables are created, `read`/`commit` behave exactly as before, and the lease methods throw.

### Channels

A log attaches to a channel, `default` unless given one, and each channel holds one `DurabilityLog` per scheduler; a second instance on a channel in use throws `DurabilityLog for channel "events" is already attached to this scheduler`. Channels share the object but nothing else: each counts its own offsets from 0, and deduplication keys, consumer cursors, retention, byte budgets, cold segments, leases, batch ids, and `load()` are all scoped to the channel. A library can keep a log next to the application's, using the same keys and consumer names, and a `trim()` or lease on one never touches the other:

```ts
const events = new DurabilityLog<Event>({ scheduler, cold });
const audit = new DurabilityLog<AuditEntry>({
  scheduler,
  channel: 'audit',
  retention: { maxRecords: 10_000 },
  cold,
});
```

Because two channels both flush a segment starting at offset 0, cold storage shared between them must include `segment.channel ?? 'default'` in the location it writes to, as in the example above; otherwise one channel's segment overwrites or refuses the other's. The stored locator stays opaque and is read back only by the channel that wrote it, so locators written before channels existed keep working on `default`.

Records use composite keys such as `(channel, offset)` and `(channel, consumer)`; existing records, cursors, segments, leases, and allocations migrate to `default` unchanged. A log whose channel no instance attaches keeps its data and runs nothing, since a log schedules no work of its own. A schema downgrade refuses to discard a non-default channel's records, cursors, segments, offset counter, leases, or allocations.

### What it is not

There is no per-record retry, timeout, or dead letter here: a log tracks positions, not attempts. When a single record must be retried independently of its neighbours, that is fanout's job, and the two compose on one object.

There is also no key compaction. `deduplicationKey` is unique per retained record, which is the opposite of a compaction key, and deduplication lasts only while the original record is retained — re-appending a key after its record was flushed or deleted creates a new record.

## When a run cannot finish

A Durable Object alarm whose handler throws is retried with backoff a limited number of times and then dropped. Every helper's `alarm()` ends by reconciling the physical alarm, and a storage error there would otherwise propagate, so enough of them in a row would leave pending work with nothing armed. Instead, a run that fails arms the physical alarm directly at `alarmMinDelayMs` from now and returns, reporting `durability.alarm.failed` with the error; the next run reconciles properly. Only when even that `setAlarm` fails does the failure reach the platform and its retries.

A run can also die without throwing: the object exceeds a memory or CPU limit, or is reset while the handler runs. The platform delivers that alarm again, a limited number of times for the same alarm time. A redelivered run (`isRetry`) therefore starts by arming the physical alarm `alarmMinDelayMs` from now. A new alarm time has a retry budget of its own, so runs that keep dying are retried at that interval for as long as work is pending, instead of the alarm being dropped. A run that finishes reconciles the alarm as usual.

## Long-running alarm calls

Alarm invocations have a 15-minute wall-time limit. If work is still pending after `alarmHandoffMs` (default 14 minutes), the scheduler retains its promise in memory, arms a fallback after `alarmMinDelayMs`, and returns from the current invocation. The next alarm attaches to the same promise instead of starting the handler again. If the object is evicted during a handoff, the next alarm reconstructs and executes the persisted pending work.
