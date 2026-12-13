import type { TransformStub } from '@durability/transforms';
import {
  DurabilitySemaphore,
  SemaphoreClient,
  SemaphoreProtocolError,
  type DurabilitySemaphoreClientConfig,
  type DurabilitySemaphoreConfig,
  type DurabilitySemaphoreEvent,
  type GrantReport,
  type GrantResult,
  type PermitGrant,
  type PermitRequest,
  type PermitSync,
  type PermitSyncResult,
  type SemaphoreAddress,
  type SemaphoreBlockedReason,
  type SemaphoreClientConfig,
  type SemaphoreHolder,
  type SemaphoreLeaseOptions,
  type SemaphoreProvisioning,
  type SemaphoreRequest,
  type SemaphoreResponse,
  type SemaphoreSession,
  type SemaphoreUsage,
} from 'durability/experimental/semaphore';
import { Effect, Predicate } from 'effect';
import { AttemptRunner } from './AttemptRunner.js';
import {
  SemaphoreProtocolReason,
  type DurabilityError,
  type DurabilityErrorClassifier,
} from './DurabilityError.js';
import { Scheduler } from './Scheduler.js';
import {
  executeAttempt,
  rawHandleBrand,
  registerRawHandle,
  stripTransientContext,
  tryDurabilityPromise,
  type AttemptServices,
} from './internal/bridge.js';

export { SemaphoreClient, SemaphoreProtocolError };

export type {
  DurabilitySemaphoreClientConfig,
  DurabilitySemaphoreEvent,
  GrantReport,
  GrantResult,
  PermitGrant,
  PermitRequest,
  PermitSync,
  PermitSyncResult,
  SemaphoreAddress,
  SemaphoreBlockedReason,
  SemaphoreClientConfig,
  SemaphoreHolder,
  SemaphoreLeaseOptions,
  SemaphoreProvisioning,
  SemaphoreRequest,
  SemaphoreResponse,
  SemaphoreSession,
  SemaphoreUsage,
};

const classifySemaphoreCause: DurabilityErrorClassifier = (cause) =>
  cause instanceof SemaphoreProtocolError
    ? new SemaphoreProtocolReason({ detail: cause.message })
    : undefined;

declare const semaphoreStubWith: TransformStub<SemaphoreSession>['with'];

type SemaphoreStubWithArgs<TTransform> = Parameters<
  typeof semaphoreStubWith<TTransform>
>;

type SemaphoreStubWithOptions<TTransform> =
  SemaphoreStubWithArgs<TTransform> extends [unknown, ...infer Options]
    ? Options
    : never;

type RequireSemaphoreResult<TTransform> =
  ReturnType<
    typeof semaphoreStubWith<TTransform>
  > extends TransformStub<SemaphoreSession>
    ? unknown
    : { readonly semaphoreClientTransformMustKeepResultTypes: never };

/** Configuration for `Semaphore.make`. */
export type SemaphoreConfig<
  LE = never,
  LR = never,
  GE = never,
  GR = never,
  CE = never,
  CR = never,
  EE = never,
  ER = never,
> = Omit<
  Extract<DurabilitySemaphoreConfig, { scheduler: unknown }>,
  | 'scheduler'
  | 'context'
  | 'limit'
  | 'groupLimit'
  | 'canGrant'
  | 'onLifecycleEvent'
> & {
  /** Evaluated once per round as a number or Effect. Lowering it never evicts running work. */
  readonly limit: number | (() => Effect.Effect<number, LE, LR>);
  /**
   * Per-group ceiling as an Effect; `undefined` means the group shares only
   * the global limit. Failing fails closed for that group with
   * `limit_resolution_error`.
   */
  readonly groupLimit?:
    | ((group: string) => Effect.Effect<number | undefined, GE, GR>)
    | undefined;
  /** Entitlement gate as an Effect; `false` blocks the group with `not_permitted`. */
  readonly canGrant?:
    | ((group: string) => Effect.Effect<boolean, CE, CR>)
    | undefined;
  /** Receives best-effort, non-durable lifecycle metrics events as an Effect. */
  readonly onLifecycleEvent?:
    | ((event: DurabilitySemaphoreEvent) => Effect.Effect<void, EE, ER>)
    | undefined;
};

/** Effect facade over `DurabilitySemaphore`. */
export interface EffectSemaphore {
  /** Underlying `DurabilitySemaphore` instance for migrations or DO RPC delegation. */
  readonly raw: DurabilitySemaphore;
  /** Runs due work across the shared scheduler. */
  readonly alarm: (
    info?: AlarmInvocationInfo
  ) => Effect.Effect<void, DurabilityError>;
  /** Handles one incoming semaphore protocol request. */
  readonly handle: (
    message: SemaphoreRequest
  ) => Effect.Effect<SemaphoreResponse, DurabilityError>;
  /** Reads the current permit and lease usage snapshot. */
  readonly usage: Effect.Effect<SemaphoreUsage, DurabilityError>;
}

/** Effect facade over a `DurabilitySemaphore.client` holder session. */
export interface EffectSemaphoreClient {
  /** Phantom brand identifying genuine registered `Semaphore.client`/`fromStub` handles. */
  readonly [rawHandleBrand]: TransformStub<SemaphoreSession>;
  /**
   * Underlying `TransformStub<SemaphoreSession>` for attaching caller
   * transforms via `raw.with(...)` or passing directly to `SemaphoreQueue.make`.
   */
  readonly raw: TransformStub<SemaphoreSession>;
  /**
   * Returns a new client with the caller transform appended, as
   * `raw.with(...)` does. Transforms that change result types are rejected.
   */
  readonly with: <TTransform>(
    transform: TTransform &
      SemaphoreStubWithArgs<TTransform>[0] &
      RequireSemaphoreResult<TTransform>,
    ...options: SemaphoreStubWithOptions<TTransform>
  ) => EffectSemaphoreClient;
  readonly request: (
    key: string,
    message: PermitRequest
  ) => Effect.Effect<PermitGrant, DurabilityError>;
  readonly sync: (
    key: string,
    message: PermitSync
  ) => Effect.Effect<PermitSyncResult, DurabilityError>;
}

/**
 * Creates an Effect-wrapped `DurabilitySemaphore` holder attached to the
 * `Scheduler` service in context.
 */
export const make = <
  LE = never,
  LR = never,
  GE = never,
  GR = never,
  CE = never,
  CR = never,
  EE = never,
  ER = never,
>(
  config: SemaphoreConfig<LE, LR, GE, GR, CE, CR, EE, ER>
): Effect.Effect<
  EffectSemaphore,
  never,
  Scheduler | AttemptServices<LR | GR | CR | ER>
> =>
  Effect.gen(function* () {
    type CapturedServices = AttemptServices<LR | GR | CR | ER>;

    const scheduler = yield* Scheduler;
    const runner = yield* AttemptRunner;

    const captured = stripTransientContext(
      yield* Effect.context<CapturedServices>()
    );

    const { limit, groupLimit, canGrant, onLifecycleEvent, ...rest } = config;

    const semaphoreConfig: DurabilitySemaphoreConfig = {
      ...rest,
      scheduler: scheduler.raw,
      limit: Predicate.isFunction(limit)
        ? () =>
            executeAttempt(
              runner,
              captured,
              { kind: 'semaphore', name: 'limit' },
              {
                'durability.entity': 'semaphore',
                'durability.name': 'limit',
              },
              Effect.suspend(() => limit())
            )
        : limit,
    };

    if (groupLimit !== undefined) {
      semaphoreConfig.groupLimit = (group) =>
        executeAttempt(
          runner,
          captured,
          { kind: 'semaphore', name: 'groupLimit', id: group },
          {
            'durability.entity': 'semaphore',
            'durability.name': 'groupLimit',
            'durability.id': group,
          },
          Effect.suspend(() => groupLimit(group))
        );
    }

    if (canGrant !== undefined) {
      semaphoreConfig.canGrant = (group) =>
        executeAttempt(
          runner,
          captured,
          { kind: 'semaphore', name: 'canGrant', id: group },
          {
            'durability.entity': 'semaphore',
            'durability.name': 'canGrant',
            'durability.id': group,
          },
          Effect.suspend(() => canGrant(group))
        );
    }

    if (onLifecycleEvent !== undefined) {
      semaphoreConfig.onLifecycleEvent = (event) =>
        executeAttempt(
          runner,
          captured,
          { kind: 'lifecycle', name: 'semaphore' },
          {
            'durability.entity': event.entityKind,
            'durability.lifecycle': event.type,
          },
          Effect.suspend(() => onLifecycleEvent(event))
        );
    }

    const raw = new DurabilitySemaphore(semaphoreConfig);

    const handle: EffectSemaphore = {
      raw,
      alarm: (info?: AlarmInvocationInfo) =>
        tryDurabilityPromise(
          'semaphore.alarm',
          () => raw.alarm(info),
          classifySemaphoreCause
        ),
      handle: (message) =>
        tryDurabilityPromise(
          'semaphore.handle',
          () => raw.handle(message),
          classifySemaphoreCause
        ),
      usage: tryDurabilityPromise(
        'semaphore.usage',
        () => raw.usage(),
        classifySemaphoreCause
      ),
    };

    registerRawHandle(handle, raw);

    return handle;
  });

/**
 * Wraps an existing `TransformStub<SemaphoreSession>` (for example after
 * attaching caller transforms via `client.raw.with(...)`) as an Effect client.
 */
export const fromStub = (
  raw: TransformStub<SemaphoreSession>
): EffectSemaphoreClient => {
  // SAFETY: `registerRawHandle` defines `[rawHandleBrand]` on `handle` and
  // registers `handle -> raw` in the private WeakMap before returning.
  const handle = {
    raw,
    with: (transform, ...options) => {
      // SAFETY: `EffectSemaphoreClient.with` accepts exactly `raw.with`'s
      // arguments for `TTransform`, and `RequireSemaphoreResult` admits only
      // transforms whose stub keeps `SemaphoreSession`'s result types.
      const withTransform = raw.with as (
        ...args: readonly unknown[]
      ) => TransformStub<SemaphoreSession>;

      return fromStub(withTransform(transform, ...options));
    },
    request: (key: string, message: PermitRequest) =>
      tryDurabilityPromise(
        'semaphore.client.request',
        () => raw.request(key, message),
        classifySemaphoreCause
      ),
    sync: (key: string, message: PermitSync) =>
      tryDurabilityPromise(
        'semaphore.client.sync',
        () => raw.sync(key, message),
        classifySemaphoreCause
      ),
  } as EffectSemaphoreClient;

  registerRawHandle(handle, raw);

  return handle;
};

/**
 * Creates a semaphore client routing requests to an application-owned holder
 * Durable Object class by key. Pass the returned handle (or a transformed
 * `fromStub(client.raw.with(...))`) directly to `SemaphoreQueue.make`.
 */
export const client = <Target extends Rpc.DurableObjectBranded>(
  config: DurabilitySemaphoreClientConfig<Target>
): EffectSemaphoreClient => fromStub(DurabilitySemaphore.client(config));
