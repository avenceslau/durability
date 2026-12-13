import {
  DurabilitySemaphoreQueue,
  type AdmittedItem,
  type DurabilitySemaphoreQueueConfig,
  type DurabilitySemaphoreQueueEvent,
  type SemaphoreHolder,
  type SemaphoreInput,
  type SemaphoreItemStatus,
  SemaphoreProtocolError,
} from 'durability/experimental/semaphore';
import { Effect, Option } from 'effect';
import { AttemptRunner } from './AttemptRunner.js';
import {
  SemaphoreProtocolReason,
  type DurabilityError,
  type DurabilityErrorClassifier,
} from './DurabilityError.js';
import { Scheduler } from './Scheduler.js';
import type { EffectSemaphoreClient } from './Semaphore.js';
import {
  executeAttempt,
  executeBoundedAttempt,
  registerRawHandle,
  stripTransientContext,
  tryDurabilityPromise,
  unwrapRawHandle,
  type AttemptServices,
} from './internal/bridge.js';

export type {
  AdmittedItem,
  DurabilitySemaphoreQueueEvent,
  SemaphoreHolder,
  SemaphoreInput,
  SemaphoreItemStatus,
};

/** Return value of `EffectSemaphoreQueue.enqueue`. */
export type SemaphoreEnqueueResult = Awaited<
  ReturnType<DurabilitySemaphoreQueue<unknown>['enqueue']>
>;

/** Return value of `EffectSemaphoreQueue.usage`. */
export type SemaphoreQueueUsage = Awaited<
  ReturnType<DurabilitySemaphoreQueue<unknown>['usage']>
>;

/** Phantom type marker allowing `SemaphoreQueue.make` to fix `Body` while inferring services. */
export interface SemaphoreQueueBody<Body> {
  readonly _body?: Body;
}

/** Declares the item body type for `SemaphoreQueue.make` without disabling service inference. */
export const body = <Body>(): SemaphoreQueueBody<Body> => ({});

const classifySemaphoreCause: DurabilityErrorClassifier = (cause) =>
  cause instanceof SemaphoreProtocolError
    ? new SemaphoreProtocolReason({ detail: cause.message })
    : undefined;

/** Configuration for `SemaphoreQueue.make`. */
export type SemaphoreQueueConfig<
  Body,
  AE = never,
  AR = never,
  FE = never,
  FR = never,
  LE = never,
  LR = never,
> = Omit<
  Extract<DurabilitySemaphoreQueueConfig<Body>, { scheduler: unknown }>,
  'scheduler' | 'context' | 'server' | 'admit' | 'finished' | 'onLifecycleEvent'
> & {
  /** Optional phantom body marker created with `SemaphoreQueue.body<MyBody>()`. */
  readonly body?: SemaphoreQueueBody<Body> | undefined;
  /** Holder client from `Semaphore.client()`, `Semaphore.fromStub()`, or a raw `SemaphoreHolder`. */
  readonly server: SemaphoreHolder | EffectSemaphoreClient;
  /**
   * Receives items once permits are confirmed. Retried until it succeeds;
   * must be idempotent on item ID.
   */
  readonly admit: (
    items: ReadonlyArray<AdmittedItem<Body>>
  ) => Effect.Effect<void, AE, AR>;
  /**
   * Returns which of the admitted item IDs are done so lost `release()` calls
   * still return permits to the holder.
   */
  readonly finished?:
    | ((
        ids: ReadonlyArray<string>
      ) => Effect.Effect<ReadonlyArray<string>, FE, FR>)
    | undefined;
  /** Receives best-effort, non-durable lifecycle metrics events as an Effect. */
  readonly onLifecycleEvent?:
    | ((event: DurabilitySemaphoreQueueEvent) => Effect.Effect<void, LE, LR>)
    | undefined;
};

/** Effect facade over `DurabilitySemaphoreQueue`. */
export interface EffectSemaphoreQueue<Body = unknown> {
  /** Underlying `DurabilitySemaphoreQueue` instance for migrations or interop. */
  readonly raw: DurabilitySemaphoreQueue<Body>;
  /** Runs due work across the shared scheduler. */
  readonly alarm: (
    info?: AlarmInvocationInfo
  ) => Effect.Effect<void, DurabilityError>;
  /** Durably accepts items, returning newly queued and duplicate IDs. */
  readonly enqueue: (
    items: ReadonlyArray<SemaphoreInput<Body>>
  ) => Effect.Effect<SemaphoreEnqueueResult, DurabilityError>;
  /** Marks an admitted item finished and schedules permit return. */
  readonly release: (id: string) => Effect.Effect<boolean, DurabilityError>;
  /** Cancels a queued or claiming item. */
  readonly cancel: (id: string) => Effect.Effect<boolean, DurabilityError>;
  /** Reads the current status of one item; `None` if unknown or released. */
  readonly status: (
    id: string
  ) => Effect.Effect<Option.Option<SemaphoreItemStatus>, DurabilityError>;
  /** Counts items in each queue status. */
  readonly usage: Effect.Effect<SemaphoreQueueUsage, DurabilityError>;
}

/**
 * Creates an Effect-wrapped `DurabilitySemaphoreQueue` attached to the
 * `Scheduler` service in context.
 */
export const make = <
  Body,
  AE = never,
  AR = never,
  FE = never,
  FR = never,
  LE = never,
  LR = never,
>(
  config: SemaphoreQueueConfig<Body, AE, AR, FE, FR, LE, LR>
): Effect.Effect<
  EffectSemaphoreQueue<Body>,
  never,
  Scheduler | AttemptServices<AR | FR | LR>
> =>
  Effect.gen(function* () {
    type CapturedServices = AttemptServices<AR | FR | LR>;

    const scheduler = yield* Scheduler;
    const runner = yield* AttemptRunner;

    const captured = stripTransientContext(
      yield* Effect.context<CapturedServices>()
    );

    const {
      body: _body,
      server,
      admit,
      finished,
      onLifecycleEvent,
      ...rest
    } = config;

    const timeoutMs = rest.attemptTimeoutMs ?? 60_000;

    // SAFETY: `unwrapRawHandle` checks the private WeakMap first and falls back
    // to own symbol `rawHandleBrand` without probing string properties on RPC stubs.
    const rawServer = (unwrapRawHandle(server) ?? server) as SemaphoreHolder;

    const queueConfig: DurabilitySemaphoreQueueConfig<Body> = {
      ...rest,
      scheduler: scheduler.raw,
      server: rawServer,
      admit: (items) =>
        executeBoundedAttempt(
          runner,
          captured,
          { kind: 'semaphore_queue', name: 'admit' },
          {
            'durability.entity': 'semaphore_queue',
            'durability.name': 'admit',
            'durability.batch_size': items.length,
          },
          Effect.suspend(() => admit(items)),
          timeoutMs
        ),
    };

    if (finished !== undefined) {
      queueConfig.finished = (ids) =>
        executeBoundedAttempt(
          runner,
          captured,
          { kind: 'semaphore_queue', name: 'finished' },
          {
            'durability.entity': 'semaphore_queue',
            'durability.name': 'finished',
            'durability.batch_size': ids.length,
          },
          Effect.suspend(() => finished(ids)).pipe(
            Effect.map((done) => [...done])
          ),
          timeoutMs
        );
    }

    if (onLifecycleEvent !== undefined) {
      queueConfig.onLifecycleEvent = (event) =>
        executeAttempt(
          runner,
          captured,
          { kind: 'lifecycle', name: 'semaphore_queue' },
          {
            'durability.entity': event.entityKind,
            'durability.lifecycle': event.type,
          },
          Effect.suspend(() => onLifecycleEvent(event))
        );
    }

    const raw = new DurabilitySemaphoreQueue<Body>(queueConfig);

    const handle: EffectSemaphoreQueue<Body> = {
      raw,
      alarm: (info?: AlarmInvocationInfo) =>
        tryDurabilityPromise(
          'semaphoreQueue.alarm',
          () => raw.alarm(info),
          classifySemaphoreCause
        ),
      enqueue: (items) =>
        tryDurabilityPromise(
          'semaphoreQueue.enqueue',
          () => raw.enqueue(items),
          classifySemaphoreCause
        ),
      release: (id) =>
        tryDurabilityPromise(
          'semaphoreQueue.release',
          () => raw.release(id),
          classifySemaphoreCause
        ),
      cancel: (id) =>
        tryDurabilityPromise(
          'semaphoreQueue.cancel',
          () => raw.cancel(id),
          classifySemaphoreCause
        ),
      status: (id) =>
        tryDurabilityPromise(
          'semaphoreQueue.status',
          () => raw.status(id),
          classifySemaphoreCause
        ).pipe(Effect.map(Option.fromUndefinedOr)),
      usage: tryDurabilityPromise(
        'semaphoreQueue.usage',
        () => raw.usage(),
        classifySemaphoreCause
      ),
    };

    registerRawHandle(handle, raw);

    return handle;
  });
