import { Context, Duration, Effect, Tracer } from 'effect';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { AttemptRunner } from './AttemptRunner.js';
import type { DurabilityError } from './DurabilityError.js';
import * as Alarms from './Alarms.js';
import * as Fanout from './Fanout.js';
import * as Log from './Log.js';
import * as Operations from './Operations.js';
import * as Scheduler from './Scheduler.js';
import { Outbox, Schedule, Topology, Tracker } from './experimental.js';
import type { Semaphore, SemaphoreQueue } from './experimental/semaphore.js';
import {
  executeBoundedAttempt,
  registerRawHandle,
  toDelayMillis,
  unwrapRawHandle,
} from './internal/bridge.js';

class Mailer extends Context.Service<
  Mailer,
  { readonly send: (to: string) => Effect.Effect<void> }
>()('@durability/effect/primitives.test/Mailer') {}

class ColdStore extends Context.Service<
  ColdStore,
  {
    readonly put: (key: string) => Effect.Effect<string>;
    readonly get: (key: string) => Effect.Effect<string | undefined>;
  }
>()('@durability/effect/primitives.test/ColdStore') {}

class Policy extends Context.Service<
  Policy,
  { readonly limitFor: (group: string) => Effect.Effect<number | undefined> }
>()('@durability/effect/primitives.test/Policy') {}

class Metrics extends Context.Service<
  Metrics,
  { readonly track: (name: string) => Effect.Effect<void> }
>()('@durability/effect/primitives.test/Metrics') {}

describe('toDelayMillis', () => {
  it('accepts zero and positive durations and rejects negative or non-finite values', () => {
    expect(toDelayMillis(0)).toBe(0);
    expect(toDelayMillis(250)).toBe(250);
    expect(toDelayMillis(Duration.zero)).toBe(0);
    expect(toDelayMillis(Duration.seconds(3))).toBe(3000);
    expect(toDelayMillis(Duration.nanos(1n))).toBe(1);
    expect(toDelayMillis(Duration.micros(500n))).toBe(1);
    expect(toDelayMillis('500 millis')).toBe(500);

    expect(() => toDelayMillis(-1)).toThrow(RangeError);
    expect(() => toDelayMillis(Duration.nanos(-1n))).toThrow(RangeError);
    expect(() =>
      toDelayMillis(
        Duration.nanos(BigInt(Number.MAX_SAFE_INTEGER) * 1_000_000n + 1n)
      )
    ).toThrow(RangeError);
    expect(() => toDelayMillis(1.5)).toThrow(RangeError);
    expect(() => toDelayMillis(Number.MAX_SAFE_INTEGER + 1)).toThrow(
      RangeError
    );
    expect(() => toDelayMillis(Number.NaN)).toThrow(RangeError);
    expect(() => toDelayMillis(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => toDelayMillis(Duration.infinity)).toThrow(RangeError);
  });

  it('preserves class-instance Tracker.source methods and unwraps spread registered handles', async () => {
    class ClassSource {
      readonly #prefix: string;

      constructor(prefix: string) {
        this.#prefix = prefix;
      }

      get(id: string) {
        return Effect.succeed<
          Tracker.TrackedRecord<{ readonly job: string }> | undefined
        >({
          id,
          name: 'job',
          generation: 'g1',
          createdAt: 1,
          state: { status: 'completed', result: `${this.#prefix}:${id}` },
        });
      }

      list() {
        return Effect.succeed<Tracker.TrackedPage<{ readonly job: string }>>({
          records: [],
        });
      }
    }

    const tracker = await Effect.runPromise(
      Tracker.make({
        sources: {
          jobs: Tracker.source(new ClassSource('cls')),
        },
      })
    );

    const handle = await Effect.runPromise(tracker.get('jobs', '42'));
    expect(handle?.state).toEqual({ status: 'completed', result: 'cls:42' });

    const raw = { id: 'raw-handle' };
    const facade = { raw };
    registerRawHandle(facade, raw);
    const copied = { ...facade };

    expect(unwrapRawHandle(facade)).toBe(raw);
    expect(unwrapRawHandle(copied)).toBe(raw);
  });

  it('interrupts timed-out Topology.client reads and finalizes their Scope', async () => {
    const events: string[] = [];

    const client = await Effect.runPromise(
      Topology.client({
        readTimeoutMs: 25,
        read: () =>
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                events.push('scope-finalized');
              })
            );

            return yield* Effect.never.pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  events.push('interrupted');
                })
              )
            );
          }),
      })
    );

    const err = await Effect.runPromise(Effect.flip(client.get('g-timeout')));
    expect(err.method).toBe('topology.client.get');

    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(events).toContain('interrupted');
    expect(events).toContain('scope-finalized');
  });

  it('does not abort long bounded attempts (> 2**31 - 1 ms) early', async () => {
    const runner = AttemptRunner.defaultValue();

    const value = await executeBoundedAttempt(
      runner,
      Context.empty(),
      { kind: 'fanout', name: 'long' },
      {},
      Effect.sleep('25 millis').pipe(Effect.as('completed')),
      2 ** 31
    );

    expect(value).toBe('completed');

    await expect(
      Effect.runPromise(
        Topology.client({
          readTimeoutMs: 2 ** 31,
          read: () => Effect.succeed(null),
        })
      )
    ).rejects.toThrow(RangeError);
  });
});

describe('full primitive type inference', () => {
  it('infers Fanout Body, target names, and union of deliver/storage/dlq/lifecycle services', () => {
    const sym = Symbol('ignored');

    const makeFanout = () =>
      Fanout.make({
        body: Fanout.body<{ readonly to: string }>(),
        targets: {
          email: {
            ackOnReturn: true,
            deliver: (messages) =>
              Effect.gen(function* () {
                const mailer = yield* Mailer;

                for (const message of messages) {
                  yield* mailer.send(message.body.to);
                }
              }),
          },
          7: {
            storage: (stored) =>
              ColdStore.use((store) =>
                store.put(stored.id).pipe(Effect.asVoid)
              ),
          },
          [sym]: {
            storage: () =>
              Policy.use((policy) => policy.limitFor('x').pipe(Effect.asVoid)),
          },
        },
        dlq: (stored) =>
          Metrics.use((metrics) => metrics.track(`dlq:${stored.id}`)),
      });

    type FanoutEffect = ReturnType<typeof makeFanout>;

    type Handle = Effect.Success<FanoutEffect>;

    expectTypeOf<Effect.Services<FanoutEffect>>().toEqualTypeOf<
      Scheduler.Scheduler | Mailer | ColdStore | Metrics
    >();
    expectTypeOf<Handle['load']>().toEqualTypeOf<
      Effect.Effect<Fanout.LoadSnapshot, DurabilityError>
    >();
    expectTypeOf<Handle['enqueue']>().toBeCallableWith(
      { body: { to: 'a@b.test' } },
      { targets: ['email', '7'] }
    );
  });

  it('infers Log Body via Log.body() marker while keeping cold/onPoison service inference', () => {
    interface OrderEvent {
      readonly orderId: string;
    }

    const makeLog = () =>
      Log.make({
        body: Log.body<OrderEvent>(),
        cold: {
          write: (segment) => {
            expectTypeOf(segment.records).toEqualTypeOf<
              Log.LogRecord<OrderEvent>[]
            >();

            return ColdStore.use((store) =>
              store.put(`seg:${segment.firstOffset}`)
            );
          },
          read: (locator) =>
            ColdStore.use((store) => store.get(locator)).pipe(
              Effect.as<Log.LogRecord<OrderEvent>[] | undefined>(undefined)
            ),
        },
        leases: {
          leaseMs: 5000,
          maxAttempts: 2,
          onPoison: (lease) => {
            expectTypeOf(lease.records).toEqualTypeOf<
              Log.LogRecord<OrderEvent>[]
            >();

            return Metrics.use((metrics) => metrics.track(lease.batchId));
          },
        },
      });

    type LogEffect = ReturnType<typeof makeLog>;

    type Handle = Effect.Success<LogEffect>;

    expectTypeOf<Effect.Services<LogEffect>>().toEqualTypeOf<
      Scheduler.Scheduler | ColdStore | Metrics
    >();
    expectTypeOf<Handle['bounds']>().toEqualTypeOf<
      Effect.Effect<Log.LogBounds, DurabilityError>
    >();
    expectTypeOf<Handle['append']>().toBeCallableWith({
      body: { orderId: 'ord-1' },
    });
  });

  it('infers Tracker handles across Effect Operations, Effect Alarms, and custom Effect sources', () => {
    const makeAll = () =>
      Effect.gen(function* () {
        const ops = yield* Operations.make({
          handlers: {
            charge: (call: Operations.EffectDurableCall<number>) =>
              Effect.succeed(`paid:${call.payload}`),
          },
        });

        const alarms = yield* Alarms.make({
          handlers: {
            expire: () => Effect.void,
          },
        });

        const custom = Tracker.source({
          results: Tracker.results<{ readonly sync: boolean }>(),
          get: (id) =>
            ColdStore.use((store) => store.get(id)).pipe(Effect.as(undefined)),
          list: () => Effect.succeed({ records: [] }),
        });

        return yield* Tracker.make({
          sources: {
            ops,
            alarms,
            custom,
          },
        });
      });

    type TrackerEffect = ReturnType<typeof makeAll>;

    type Handle = Effect.Success<TrackerEffect>;

    expectTypeOf<Effect.Services<TrackerEffect>>().toEqualTypeOf<
      Scheduler.Scheduler | ColdStore
    >();

    const checkGet = (tracker: Handle) => tracker.get('ops', 'op-1');

    type OpsHandle = NonNullable<Effect.Success<ReturnType<typeof checkGet>>>;

    expectTypeOf<OpsHandle['get']>().toEqualTypeOf<
      Effect.Effect<Tracker.TrackedResult<string>, DurabilityError>
    >();
    expectTypeOf<OpsHandle['wait']>().toEqualTypeOf<
      (
        timeout: Duration.Input
      ) => Effect.Effect<Tracker.TrackedResult<string>, DurabilityError>
    >();
  });

  it('infers Outbox, Topology (make + client), Schedule, Semaphore, and SemaphoreQueue services', () => {
    const makeOutbox = () =>
      Outbox.make({
        publish: (entries: ReadonlyArray<Outbox.EffectOutboxEntry<string>>) =>
          Effect.gen(function* () {
            const mailer = yield* Mailer;

            for (const entry of entries) {
              yield* mailer.send(entry.value);
            }
          }),
        onLifecycleEvent: (event) =>
          Metrics.use((metrics) => metrics.track(event.type)),
      });

    expectTypeOf<
      Effect.Services<ReturnType<typeof makeOutbox>>
    >().toEqualTypeOf<Scheduler.Scheduler | Mailer | Metrics>();

    interface ShardMeta {
      readonly region: string;
    }

    const makeTopology = () =>
      Topology.make({
        meta: Topology.meta<ShardMeta>(),
        publish: {
          write: (snapshot, encoded) => {
            expectTypeOf(snapshot.members).toEqualTypeOf<
              readonly Topology.TopologyMember<ShardMeta>[]
            >();

            return ColdStore.use((store) =>
              store.put(`${snapshot.group}:${encoded}`).pipe(Effect.asVoid)
            );
          },
          delete: (group) =>
            Metrics.use((metrics) => metrics.track(`del:${group}`)),
        },
        states: {
          routing: {
            deliver: (
              member: Topology.TopologyMember<ShardMeta>,
              update: Topology.TopologyStateUpdate<{ readonly weight: number }>
            ) =>
              Mailer.use((mailer) =>
                mailer.send(`${member.meta.region}:${update.value.weight}`)
              ),
          },
        },
      });

    expectTypeOf<
      Effect.Services<ReturnType<typeof makeTopology>>
    >().toEqualTypeOf<Scheduler.Scheduler | ColdStore | Metrics | Mailer>();

    const makeTopologyClient = () =>
      Topology.client({
        meta: Topology.meta<ShardMeta>(),
        read: (group) => ColdStore.use((store) => store.get(group)),
      });

    expectTypeOf<
      Effect.Services<ReturnType<typeof makeTopologyClient>>
    >().toEqualTypeOf<ColdStore>();

    const makeSchedule = () =>
      Schedule.make({
        nextOccurrence: (_expr, after) => after + 60_000,
        run: (ctx) =>
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() => Effect.void);
            yield* Effect.service(Tracer.ParentSpan);
            yield* Mailer.use((mailer) => mailer.send(ctx.idempotencyKey));
          }),
        onOutcome: (_run, outcome) =>
          Metrics.use((metrics) => metrics.track(outcome.status)),
      });

    expectTypeOf<
      Effect.Services<ReturnType<typeof makeSchedule>>
    >().toEqualTypeOf<Scheduler.Scheduler | Mailer | Metrics>();

    const checkSemaphore = (
      makeSemaphore: typeof Semaphore.make,
      makeSemaphoreQueue: typeof SemaphoreQueue.make,
      holder: Semaphore.SemaphoreHolder
    ) => {
      const semEffect = makeSemaphore({
        limit: () =>
          Policy.use((policy) => policy.limitFor('global')).pipe(
            Effect.map((n) => n ?? 5)
          ),
        groupLimit: (group) => Policy.use((policy) => policy.limitFor(group)),
        canGrant: () => Effect.succeed(true),
        onLifecycleEvent: (event) =>
          Metrics.use((metrics) => metrics.track(event.type)),
      });

      const queueEffect = makeSemaphoreQueue({
        server: holder,
        clientId: 'worker-1',
        admit: (items: ReadonlyArray<SemaphoreQueue.AdmittedItem<string>>) =>
          Mailer.use((mailer) => mailer.send(items[0]?.body ?? 'empty')),
        finished: (ids) =>
          Metrics.use((metrics) => metrics.track(`check:${ids.length}`)).pipe(
            Effect.as(ids)
          ),
      });

      return { semEffect, queueEffect };
    };

    type SemTypes = ReturnType<typeof checkSemaphore>;

    expectTypeOf<Effect.Services<SemTypes['semEffect']>>().toEqualTypeOf<
      Scheduler.Scheduler | Policy | Metrics
    >();
    expectTypeOf<Effect.Services<SemTypes['queueEffect']>>().toEqualTypeOf<
      Scheduler.Scheduler | Mailer | Metrics
    >();
  });
});
