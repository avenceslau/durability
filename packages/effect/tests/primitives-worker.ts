import { timeout } from '@durability/transforms';
import { DurableObject } from 'cloudflare:workers';
import {
  Context,
  Effect,
  Layer,
  ManagedRuntime,
  Option,
  Schema,
  Stream,
} from 'effect';
import { Alarms, Fanout, Log, Operations, Scheduler } from '../src/index.js';
import { Outbox, Schedule, Topology, Tracker } from '../src/experimental.js';
import { Semaphore, SemaphoreQueue } from '../src/experimental/semaphore.js';
import { RoutingLoad } from '../src/Routing.js';

interface TagConfig {
  readonly tag: string;
}

class BatchFailed extends Schema.TaggedError<BatchFailed>()('BatchFailed', {
  values: Schema.Array(Schema.Finite),
}) {}

class TagService extends Context.Service<TagService, TagConfig>()(
  '@durability/effect/tests/primitives-worker/TagService'
) {}

interface PrimitivesState {
  readonly fanoutDelivered: string[];
  readonly fanoutStored: string[];
  readonly fanoutDlq: string[];
  readonly fanoutMemoCalls: number;
  readonly coldSegments: Map<
    string,
    Log.LogRecord<{ readonly text: string }>[]
  >;
  readonly poisonedBatches: string[];
  readonly outboxPublished: string[];
  readonly outboxAttempts: number;
  readonly topologyPublished: Map<string, string>;
  readonly topologyDeliveries: string[];
  readonly scheduleRuns: string[];
  readonly scheduleOutcomes: string[];
  readonly scheduleInterrupts: string[];
  readonly admittedItems: string[];
}

interface MutablePrimitivesState {
  fanoutDelivered: string[];
  fanoutStored: string[];
  fanoutDlq: string[];
  fanoutMemoCalls: number;
  coldSegments: Map<string, Log.LogRecord<{ readonly text: string }>[]>;
  poisonedBatches: string[];
  outboxPublished: string[];
  outboxAttempts: number;
  topologyPublished: Map<string, string>;
  topologyDeliveries: string[];
  scheduleRuns: string[];
  scheduleOutcomes: string[];
  scheduleInterrupts: string[];
  admittedItems: string[];
}

const makePrimitivesHandle = (
  env: Cloudflare.Env,
  state: MutablePrimitivesState,
  routingLoad: RoutingLoad
) =>
  Effect.gen(function* () {
    const ops = yield* Operations.make({
      channel: 'tracked-ops',
      retries: { maxAttempts: 2, delay: () => 5 },
      handlers: {
        compute: (call: Operations.EffectDurableCall<number>) =>
          TagService.use((svc) =>
            Effect.succeed(`${svc.tag}:${call.payload * 2}`)
          ),
      },
    });

    const alarms = yield* Alarms.make({
      channel: 'tracked-alarms',
      handlers: {
        ping: () => Effect.void,
      },
    });

    const customRecords = new Map<
      string,
      Tracker.TrackedRecord<{ readonly sync: number }>
    >();

    const customSource = Tracker.source({
      results: Tracker.results<{ readonly sync: number }>(),
      get: (id) => Effect.sync(() => customRecords.get(id)),
      list: () => Effect.sync(() => ({ records: [...customRecords.values()] })),
    });

    const tracker = yield* Tracker.make({
      sources: {
        ops,
        alarms,
        custom: customSource,
      },
    });

    const fanout = yield* Fanout.make({
      body: Fanout.body<{ readonly kind: string; readonly value: string }>(),
      routing: routingLoad,
      retries: { maxAttempts: 2, delay: () => 5 },
      targets: {
        worker: {
          deliver: (messages) =>
            Effect.gen(function* () {
              const svc = yield* TagService;

              for (const message of messages) {
                if (message.body.kind === 'dead') {
                  yield* message.deadLetter;
                  continue;
                }

                const computed = yield* message.memoize(
                  'step',
                  Effect.sync(() => {
                    state.fanoutMemoCalls += 1;

                    return `${svc.tag}:${message.body.value}`;
                  })
                );

                if (
                  message.body.kind === 'retry-once' &&
                  message.attempt === 1
                ) {
                  yield* message.retry(5);
                  continue;
                }

                state.fanoutDelivered.push(computed);
                yield* message.ack;
              }
            }),
        },
        archive: {
          storage: (stored) =>
            TagService.use((svc) =>
              Effect.sync(() => {
                state.fanoutStored.push(`${svc.tag}:${stored.body.value}`);
              })
            ),
        },
      },
      dlq: (stored) =>
        TagService.use((svc) =>
          Effect.sync(() => {
            state.fanoutDlq.push(
              `${svc.tag}:${stored.target}:${stored.body.value}`
            );
          })
        ),
    });

    const log = yield* Log.make({
      body: Log.body<{ readonly text: string }>(),
      retention: { maxRecords: 2 },
      cold: {
        write: (segment) =>
          TagService.use((svc) =>
            Effect.sync(() => {
              const locator = `${svc.tag}:${segment.firstOffset}-${segment.lastOffset}`;
              state.coldSegments.set(locator, segment.records);

              return locator;
            })
          ),
        read: (locator) => Effect.sync(() => state.coldSegments.get(locator)),
      },
      leases: {
        leaseMs: 100,
        maxAttempts: 2,
        onPoison: (lease) =>
          TagService.use((svc) =>
            Effect.sync(() => {
              state.poisonedBatches.push(`${svc.tag}:${lease.batchId}`);
            })
          ),
      },
    });

    const streamLog = yield* Log.make({
      channel: 'stream',
      body: Log.body<{ readonly n: number }>(),
      leases: { leaseMs: 60_000 },
    });

    const outbox = yield* Outbox.make({
      value: Outbox.value<string>(),
      retries: { delay: () => 5 },
      publish: (entries) =>
        Effect.gen(function* () {
          const svc = yield* TagService;
          state.outboxAttempts += 1;

          for (const entry of entries) {
            if (state.outboxAttempts === 1) {
              yield* entry.retry(5);
              continue;
            }

            state.outboxPublished.push(
              `${svc.tag}:${entry.key}@${entry.version}=${entry.value}`
            );
          }
        }),
    });

    const topology = yield* Topology.make({
      meta: Topology.meta<{ readonly zone: string }>(),
      publish: {
        write: (snapshot, encoded) =>
          Effect.sync(() => {
            state.topologyPublished.set(snapshot.group, encoded);
          }),
        delete: (group) =>
          Effect.sync(() => {
            state.topologyPublished.delete(group);
          }),
      },
      states: {
        weights: {
          deliver: (
            member,
            update: Topology.TopologyStateUpdate<{ readonly weight: number }>
          ) =>
            TagService.use((svc) =>
              Effect.sync(() => {
                state.topologyDeliveries.push(
                  `${svc.tag}:${member.id}:${member.meta.zone}:${update.value.weight}`
                );
              })
            ),
        },
      },
    });

    const topologyClient = yield* Topology.client({
      meta: Topology.meta<{ readonly zone: string }>(),
      read: (group) =>
        Effect.sync(() => state.topologyPublished.get(group) ?? null),
    });

    const schedule = yield* Schedule.make({
      channel: 'normal',
      nextOccurrence: (expression, after) => {
        const target = Number(expression);

        return after < target ? target : undefined;
      },
      run: (ctx) =>
        TagService.use((svc) =>
          Effect.sync(() => {
            state.scheduleRuns.push(`${svc.tag}:${ctx.scheduledTime}`);
          })
        ),
      onOutcome: (delivery, outcome) =>
        TagService.use((svc) =>
          Effect.sync(() => {
            state.scheduleOutcomes.push(
              `${svc.tag}:${delivery.scheduledTime}:${outcome.status}`
            );
          })
        ),
    });

    const timeoutSchedule = yield* Schedule.make({
      channel: 'timeout',
      runTimeoutMs: 40,
      nextOccurrence: (expression, after) => {
        const target = Number(expression);

        return after < target ? target : undefined;
      },
      run: () =>
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              state.scheduleInterrupts.push('scope-finalizer');
            })
          );

          return yield* Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                state.scheduleInterrupts.push('onInterrupt');
              })
            )
          );
        }),
      onOutcome: (_delivery, outcome) =>
        Effect.sync(() => {
          state.scheduleOutcomes.push(`timeout:${outcome.status}`);
        }),
    });

    const semaphoreClient = Semaphore.client({
      target: EffectSemaphoreHolderObject,
      namespace: () => env.EFFECT_SEMAPHORE_HOLDER,
      invoke: (stub, message) => stub.handleSemaphore(message),
    });

    const timedSemaphoreClient = semaphoreClient.with(timeout, 5_000);

    const semaphoreQueue = yield* SemaphoreQueue.make({
      body: SemaphoreQueue.body<string>(),
      server: timedSemaphoreClient,
      clientId: 'worker-do',
      admit: (items) =>
        TagService.use((svc) =>
          Effect.sync(() => {
            for (const item of items) {
              state.admittedItems.push(`${svc.tag}:${item.id}:${item.body}`);
            }
          })
        ),
    });

    return {
      ops,
      alarms,
      customRecords,
      tracker,
      fanout,
      log,
      streamLog,
      outbox,
      topology,
      topologyClient,
      schedule,
      timeoutSchedule,
      timedSemaphoreClient,
      semaphoreQueue,
    };
  });

type PrimitivesHandle = Effect.Success<ReturnType<typeof makePrimitivesHandle>>;

class PrimitivesService extends Context.Service<
  PrimitivesService,
  PrimitivesHandle
>()('@durability/effect/tests/primitives-worker/PrimitivesService') {}

class SemaphoreHolderService extends Context.Service<
  SemaphoreHolderService,
  Semaphore.EffectSemaphore
>()('@durability/effect/tests/primitives-worker/SemaphoreHolderService') {}

export class EffectSemaphoreHolderObject extends DurableObject<Cloudflare.Env> {
  readonly #runtime: ManagedRuntime.ManagedRuntime<
    SemaphoreHolderService | Scheduler.Scheduler,
    never
  >;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);

    const tagLayer = Layer.succeed(TagService, TagService.of({ tag: 'sem' }));

    const schedulerLayer = Scheduler.layer(ctx, {
      onAlarmRetry: () => Effect.void,
    });

    const semLayer = Layer.effect(
      SemaphoreHolderService,
      Semaphore.make({
        limit: () => TagService.use(() => Effect.succeed(2)),
        groupLimit: (group) =>
          Effect.succeed(group === 'limited' ? 1 : undefined),
        canGrant: (group) => Effect.succeed(group !== 'denied'),
        roundWaitMs: 5,
        roundPeriodMs: 10,
      })
    ).pipe(Layer.provide(Layer.merge(schedulerLayer, tagLayer)));

    this.#runtime = ManagedRuntime.make(Layer.merge(schedulerLayer, semLayer));
  }

  override alarm(info?: AlarmInvocationInfo): Promise<void> {
    return this.#runtime.runPromise(
      Scheduler.Scheduler.use((scheduler) => scheduler.alarm(info))
    );
  }

  handleSemaphore(
    message: Semaphore.SemaphoreRequest
  ): Promise<Semaphore.SemaphoreResponse> {
    return this.#runtime.runPromise(
      SemaphoreHolderService.use((sem) => sem.handle(message))
    );
  }

  semaphoreUsage() {
    return this.#runtime.runPromise(
      SemaphoreHolderService.use((sem) => sem.usage)
    );
  }
}

export class EffectPrimitivesTestObject extends DurableObject<Cloudflare.Env> {
  readonly #state: MutablePrimitivesState = {
    fanoutDelivered: [],
    fanoutStored: [],
    fanoutDlq: [],
    fanoutMemoCalls: 0,
    coldSegments: new Map(),
    poisonedBatches: [],
    outboxPublished: [],
    outboxAttempts: 0,
    topologyPublished: new Map(),
    topologyDeliveries: [],
    scheduleRuns: [],
    scheduleOutcomes: [],
    scheduleInterrupts: [],
    admittedItems: [],
  };

  readonly #routingLoad = new RoutingLoad();

  readonly #runtime: ManagedRuntime.ManagedRuntime<
    PrimitivesService | Scheduler.Scheduler,
    never
  >;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);

    const tagLayer = Layer.succeed(TagService, TagService.of({ tag: 'eff' }));

    const schedulerLayer = Scheduler.layer(ctx, {
      onAlarmRetry: () => Effect.void,
    });

    const primitivesLayer = Layer.effect(
      PrimitivesService,
      makePrimitivesHandle(env, this.#state, this.#routingLoad)
    ).pipe(Layer.provide(Layer.merge(schedulerLayer, tagLayer)));

    this.#runtime = ManagedRuntime.make(
      Layer.merge(schedulerLayer, primitivesLayer)
    );
  }

  override alarm(info?: AlarmInvocationInfo): Promise<void> {
    return this.#runtime.runPromise(
      Scheduler.Scheduler.use((scheduler) => scheduler.alarm(info))
    );
  }

  enqueueFanout(
    input: Fanout.FanoutInput<{ readonly kind: string; readonly value: string }>
  ) {
    return this.#runtime.runPromise(
      PrimitivesService.use((p) => p.fanout.enqueue(input))
    );
  }

  fanoutLoad() {
    return this.#runtime.runPromise(
      PrimitivesService.use((p) => p.fanout.load)
    );
  }

  runLogScenario() {
    return this.#runtime.runPromise(
      PrimitivesService.use((p) =>
        Effect.gen(function* () {
          const appended = yield* p.log.append([
            { body: { text: 'a' } },
            { body: { text: 'b' } },
            { body: { text: 'c' } },
            { body: { text: 'd' } },
          ]);

          const trimmed = yield* p.log.trim;
          const bounds = yield* p.log.bounds;
          const coldPage = yield* p.log.read({ from: 0, limit: 4 });

          const hotPage = yield* p.log.read({
            from: coldPage.nextOffset,
            limit: 4,
          });

          const unsetCursor = yield* p.log.cursor('reader');
          yield* p.log.commit('reader', 2);
          const cursor = yield* p.log.cursor('reader');
          const cursors = yield* p.log.cursors;

          const firstLease = yield* p.log.lease('poison-consumer', 1);

          if (Option.isSome(firstLease)) {
            yield* p.log.nack('poison-consumer', firstLease.value.batchId);
          }

          const secondLease = yield* p.log.lease('poison-consumer', 1);

          if (Option.isSome(secondLease)) {
            yield* p.log.nack('poison-consumer', secondLease.value.batchId);
          }

          const thirdLease = yield* p.log.lease('poison-consumer', 1);

          if (Option.isSome(thirdLease)) {
            yield* p.log.ack('poison-consumer', thirdLease.value.batchId);
          }

          const staleAck = yield* p.log
            .ack('poison-consumer', 'missing-batch')
            .pipe(
              Effect.as('acked'),
              Effect.catchReason('DurabilityError', 'LogLease', (reason) =>
                Effect.succeed(reason.detail)
              )
            );

          return {
            unsetCursor: Option.getOrUndefined(unsetCursor),
            staleAck,
            appended,
            trimmed,
            bounds,
            coldTexts: coldPage.records.map((r) => r.body.text),
            hotTexts: hotPage.records.map((r) => r.body.text),
            cursor: Option.getOrUndefined(cursor),
            cursors,
          };
        })
      )
    );
  }

  runLogStreamScenario() {
    return this.#runtime.runPromise(
      PrimitivesService.use(({ streamLog }) =>
        Effect.gen(function* () {
          yield* streamLog.append(
            [1, 2, 3, 4, 5].map((n) => ({ body: { n } }))
          );

          const all = yield* Stream.runCollect(streamLog.stream({ limit: 2 }));

          const tail = yield* Stream.runCollect(
            streamLog.stream({ from: 3, limit: 1 })
          );

          const values = (lease: Log.LogLease<{ readonly n: number }>) =>
            lease.records.map((record) => record.body.n);

          const claim = () =>
            streamLog
              .withLease('worker', (lease) => Effect.succeed(values(lease)), {
                limit: 2,
              })
              .pipe(Effect.map(Option.getOrUndefined));

          const first = yield* claim();

          const failed = yield* streamLog
            .withLease(
              'worker',
              (lease) =>
                Effect.fail(new BatchFailed({ values: values(lease) })),
              { limit: 2 }
            )
            .pipe(
              Effect.as(undefined),
              Effect.catchTag('BatchFailed', (err) =>
                Effect.succeed(err.values)
              )
            );

          const redelivered = yield* claim();
          const last = yield* claim();
          const empty = yield* claim();
          const cursor = yield* streamLog.cursor('worker');
          const discarded = yield* streamLog.discardBefore(2);

          const truncated = yield* Stream.runCollect(
            streamLog.stream({ from: 0 })
          ).pipe(
            Effect.as(undefined),
            Effect.catchReason('DurabilityError', 'LogTruncated', (reason) =>
              Effect.succeed({
                requestedOffset: reason.requestedOffset,
                oldestOffset: reason.oldestOffset,
              })
            )
          );

          return {
            all: all.map((record) => record.body.n),
            tail: tail.map((record) => record.offset),
            first,
            failed,
            redelivered,
            last,
            empty,
            cursor: Option.getOrUndefined(cursor),
            discarded,
            truncated,
          };
        })
      )
    );
  }

  runTrackerScenario() {
    return this.#runtime.runPromise(
      PrimitivesService.use((p) =>
        Effect.gen(function* () {
          p.customRecords.set('custom-1', {
            id: 'custom-1',
            name: 'sync',
            generation: 'g1',
            createdAt: Date.now(),
            state: { status: 'completed', result: 99 },
          });

          yield* p.ops.compute({ id: 'op-1', payload: 21 });
          yield* p.ops.compute({ id: 'op-2', payload: 1 });
          yield* p.ops.compute({ id: 'op-3', payload: 2 });
          yield* p.alarms.ping(Date.now() + 60_000);
          const handle = yield* p.tracker.get('ops', 'op-1');
          const missing = yield* p.tracker.get('ops', 'op-missing');

          const waited = Option.isSome(handle)
            ? yield* handle.value.wait('2 seconds')
            : undefined;

          const page = yield* p.tracker.records({});

          const streamed = yield* Stream.runCollect(
            p.tracker.stream({ limit: 2 })
          );

          const streamedOps = yield* Stream.runCollect(
            p.tracker.streamRecords({ source: 'ops', limit: 1 })
          );

          return {
            waited,
            missing: Option.isNone(missing),
            sources: page.records.map((r) => r.source).sort(),
            streamed: streamed.map((item) => `${item.source}:${item.id}`),
            streamedOps: streamedOps.map((record) => record.id),
          };
        })
      )
    );
  }

  stageOutbox(key: string, value: string) {
    return this.#runtime.runPromise(
      PrimitivesService.use((p) => p.outbox.stage(key, value))
    );
  }

  runTopologyScenario() {
    return this.#runtime.runPromise(
      PrimitivesService.use((p) =>
        Effect.gen(function* () {
          const updated = yield* p.topology.update('g1', () => ({
            members: [{ id: 'm1', state: 'active', meta: { zone: 'us-east' } }],
            states: { weights: { weight: 10 } },
          }));

          const snap = yield* p.topology.snapshot('g1');
          const view = yield* p.topologyClient.get('g1');

          return {
            published: updated.published,
            snapVersion: Option.getOrUndefined(snap)?.version,
            viewSource: view.source,
            zone: view.members[0]?.meta.zone,
          };
        })
      )
    );
  }

  setNormalSchedule(delayMs: number) {
    return this.#runtime.runPromise(
      PrimitivesService.use((p) =>
        Effect.gen(function* () {
          const due = Date.now() + delayMs;

          const scheduled = yield* p.schedule.set({
            expression: String(due),
            version: 1,
          });

          return { scheduled, due };
        })
      )
    );
  }

  getNormalSchedule() {
    return this.#runtime.runPromise(
      PrimitivesService.use((p) =>
        p.schedule.get.pipe(Effect.map(Option.getOrUndefined))
      )
    );
  }

  setTimeoutSchedule(delayMs: number) {
    return this.#runtime.runPromise(
      PrimitivesService.use((p) =>
        Effect.gen(function* () {
          const due = Date.now() + delayMs;

          const scheduled = yield* p.timeoutSchedule.set({
            expression: String(due),
            version: 1,
          });

          return { scheduled, due };
        })
      )
    );
  }

  enqueueSemaphoreItem(key: string, id: string, body: string) {
    return this.#runtime.runPromise(
      PrimitivesService.use((p) =>
        p.semaphoreQueue.enqueue([{ id, key, body }])
      )
    );
  }

  releaseSemaphoreItem(id: string) {
    return this.#runtime.runPromise(
      PrimitivesService.use((p) => p.semaphoreQueue.release(id))
    );
  }

  semaphoreItemStatus(id: string) {
    return this.#runtime.runPromise(
      PrimitivesService.use((p) =>
        p.semaphoreQueue.status(id).pipe(Effect.map(Option.getOrUndefined))
      )
    );
  }

  semaphoreProtocolReason() {
    return this.#runtime.runPromise(
      PrimitivesService.use((p) =>
        p.timedSemaphoreClient
          .request('', {
            type: 'request',
            v: 1,
            clientId: 'probe',
            demand: [],
            grants: [],
          })
          .pipe(
            Effect.as(undefined),
            Effect.catchReason(
              'DurabilityError',
              'SemaphoreProtocol',
              (reason) => Effect.succeed(reason.detail)
            )
          )
      )
    );
  }

  semaphoreQueueUsage() {
    return this.#runtime.runPromise(
      PrimitivesService.use((p) => p.semaphoreQueue.usage)
    );
  }

  snapshotState(): Omit<
    PrimitivesState,
    'coldSegments' | 'topologyPublished'
  > & {
    readonly coldSegmentCount: number;
    readonly topologyPublishedKeys: string[];
  } {
    return {
      fanoutDelivered: [...this.#state.fanoutDelivered],
      fanoutStored: [...this.#state.fanoutStored],
      fanoutDlq: [...this.#state.fanoutDlq],
      fanoutMemoCalls: this.#state.fanoutMemoCalls,
      poisonedBatches: [...this.#state.poisonedBatches],
      outboxPublished: [...this.#state.outboxPublished],
      outboxAttempts: this.#state.outboxAttempts,
      topologyDeliveries: [...this.#state.topologyDeliveries],
      scheduleRuns: [...this.#state.scheduleRuns],
      scheduleOutcomes: [...this.#state.scheduleOutcomes],
      scheduleInterrupts: [...this.#state.scheduleInterrupts],
      admittedItems: [...this.#state.admittedItems],
      coldSegmentCount: this.#state.coldSegments.size,
      topologyPublishedKeys: [...this.#state.topologyPublished.keys()],
    };
  }
}
