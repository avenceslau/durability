import {
  DurabilityFanout,
  type DurabilityFanoutConfig,
  type DurabilityFanoutEvent,
  type DurabilityFanoutMessage,
  type EnqueueResult,
  type FanoutEnqueueOptions,
  type FanoutInput,
  type FanoutTarget,
  type LoadSnapshot,
  type StoredMessage,
} from 'durability';
import { Effect, Predicate } from 'effect';
import type { Context, Duration, Scope, Tracer } from 'effect';
import { AttemptRunner, type AttemptRunnerService } from './AttemptRunner.js';
import type { DurabilityError } from './DurabilityError.js';
import { wrapMemoize, type EffectDurableMemoize } from './Memoize.js';
import { Scheduler } from './Scheduler.js';
import {
  executeAttempt,
  executeBoundedAttempt,
  isReadonlyArray,
  registerRawHandle,
  stripTransientContext,
  toDelayMillis,
  tryDurabilityPromise,
  type AttemptServices,
} from './internal/bridge.js';

export type {
  DurabilityFanoutEvent,
  EnqueueResult,
  FanoutEnqueueOptions,
  FanoutInput,
  LoadSnapshot,
  StoredMessage,
};

/**
 * One message handed to an Effect fanout target's `deliver` callback.
 *
 * Settlement Effects (`ack`, `retry`, `deadLetter`) must complete within the
 * active `deliver` attempt; calling them from a detached fiber after `deliver`
 * settles fails with `FanoutSettlementError`.
 */
export interface EffectFanoutMessage<Body = unknown> {
  readonly id: string;
  readonly deliveryId: string;
  readonly target: string;
  readonly body: Body;
  readonly attempt: number;
  readonly enqueuedAt: number;
  readonly memoize: EffectDurableMemoize;
  readonly ack: Effect.Effect<void, DurabilityError>;
  readonly retry: (
    delay?: Duration.Input
  ) => Effect.Effect<void, DurabilityError>;
  readonly deadLetter: Effect.Effect<void, DurabilityError>;
}

type FanoutExecutionOptions = Omit<
  Extract<DurabilityFanoutConfig<never>, { scheduler: unknown }>,
  | 'scheduler'
  | 'context'
  | 'channel'
  | 'targets'
  | 'routing'
  | 'dlq'
  | 'maxBatchSize'
  | 'batchDelayMs'
  | 'onLifecycleEvent'
>;

/** Effectful delivery or storage target for `Fanout.make`. */
export type EffectFanoutTarget<
  Body,
  E = never,
  R = never,
> = FanoutExecutionOptions &
  (
    | {
        readonly deliver: (
          messages: ReadonlyArray<EffectFanoutMessage<Body>>
        ) => Effect.Effect<void, E, R>;
        readonly ackOnReturn?: boolean | undefined;
        readonly storage?: never;
      }
    | {
        readonly storage: (
          message: StoredMessage<Body>
        ) => Effect.Effect<void, E, R>;
        readonly deliver?: never;
        readonly ackOnReturn?: never;
      }
  );

/** Constraint for a map of Effect fanout targets. */
export type EffectFanoutTargets<Body> = Record<
  string,
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  EffectFanoutTarget<Body, any, any>
>;

type FanoutTargetServices<Target> = Target extends {
  readonly deliver: (messages: never) => Effect.Effect<void, infer _E, infer R>;
}
  ? R
  : Target extends {
        readonly storage: (
          message: never
        ) => Effect.Effect<void, infer _E, infer R>;
      }
    ? R
    : never;

/** Union of Effect services required by every target in a map. */
export type EffectFanoutServices<Targets extends Record<string, unknown>> = {
  [Name in Exclude<keyof Targets, symbol>]: FanoutTargetServices<Targets[Name]>;
}[Exclude<keyof Targets, symbol>];

/** Enqueue options narrowed to the configured target names. */
export interface EffectFanoutEnqueueOptions<
  TargetNames extends string = string,
> {
  readonly targets?: ReadonlyArray<TargetNames> | undefined;
}

/** Phantom type marker allowing `Fanout.make` to fix `Body` while inferring target services. */
export interface FanoutBody<Body> {
  readonly _body?: Body;
}

/** Declares the message body type for `Fanout.make` without disabling service inference. */
export const body = <Body>(): FanoutBody<Body> => ({});

/** Configuration for `Fanout.make`. */
export type FanoutConfig<
  Body,
  Targets extends EffectFanoutTargets<Body>,
  DE = never,
  DR = never,
  LE = never,
  LR = never,
> = Omit<
  Extract<DurabilityFanoutConfig<Body>, { scheduler: unknown }>,
  'scheduler' | 'context' | 'targets' | 'dlq' | 'onLifecycleEvent'
> & {
  /** Optional phantom body marker created with `Fanout.body<MyBody>()`. */
  readonly body?: FanoutBody<Body> | undefined;
  readonly targets: Targets;
  /** Receives terminal failures as an Effect. Without it, terminal deliveries are dropped. */
  readonly dlq?:
    | ((message: StoredMessage<Body>) => Effect.Effect<void, DE, DR>)
    | undefined;
  /** Receives best-effort, non-durable lifecycle metrics events as an Effect. */
  readonly onLifecycleEvent?:
    | ((event: DurabilityFanoutEvent) => Effect.Effect<void, LE, LR>)
    | undefined;
};

/** Effect facade over `DurabilityFanout`. */
export interface EffectFanout<
  Body = unknown,
  TargetNames extends string = string,
> {
  /** Underlying `DurabilityFanout` instance for migrations or interop. */
  readonly raw: DurabilityFanout<Body>;
  /** Runs due work across the shared scheduler. */
  readonly alarm: (
    info?: AlarmInvocationInfo
  ) => Effect.Effect<void, DurabilityError>;
  /** Reads the current advisory load snapshot for this fanout instance. */
  readonly load: Effect.Effect<LoadSnapshot, DurabilityError>;
  /**
   * Atomically accepts one message or a batch. `EnqueueResult` stays in the
   * success channel so definite input rejections remain distinguishable from
   * uncertain storage/commit failures.
   */
  readonly enqueue: (
    messages: FanoutInput<Body> | ReadonlyArray<FanoutInput<Body>>,
    options?: EffectFanoutEnqueueOptions<TargetNames>
  ) => Effect.Effect<EnqueueResult<string[]>, DurabilityError>;
}

const wrapFanoutMessage = <Body>(
  raw: DurabilityFanoutMessage<Body>
): EffectFanoutMessage<Body> => ({
  id: raw.id,
  deliveryId: raw.deliveryId,
  target: raw.target,
  body: raw.body,
  attempt: raw.attempt,
  enqueuedAt: raw.enqueuedAt,
  memoize: wrapMemoize(raw.memoize),
  ack: tryDurabilityPromise(`fanout.${raw.target}.ack`, () => raw.ack()),
  retry: (delay?: Duration.Input) =>
    tryDurabilityPromise(`fanout.${raw.target}.retry`, () =>
      delay === undefined ? raw.retry() : raw.retry(toDelayMillis(delay))
    ),
  deadLetter: tryDurabilityPromise(`fanout.${raw.target}.deadLetter`, () =>
    raw.deadLetter()
  ),
});

interface BoundDeliverTarget<Body, R> extends FanoutExecutionOptions {
  readonly deliver: (
    messages: ReadonlyArray<EffectFanoutMessage<Body>>
  ) => Effect.Effect<void, never, R | Scope.Scope | Tracer.ParentSpan>;
  readonly ackOnReturn?: boolean | undefined;
}

interface BoundStorageTarget<Body, R> extends FanoutExecutionOptions {
  readonly storage: (
    message: StoredMessage<Body>
  ) => Effect.Effect<void, never, R | Scope.Scope | Tracer.ParentSpan>;
}

const hasDeliver = <Body, R>(
  target: BoundDeliverTarget<Body, R> | BoundStorageTarget<Body, R>
): target is BoundDeliverTarget<Body, R> =>
  Predicate.hasProperty(target, 'deliver') &&
  Predicate.isFunction(target.deliver);

const defaultFanoutTimeoutMs = 300_000;

const wrapTarget = <Body, R>(
  name: string,
  target: BoundDeliverTarget<Body, R> | BoundStorageTarget<Body, R>,
  defaultTimeoutMs: number,
  runner: AttemptRunnerService,
  captured: Context.Context<R>
): FanoutTarget<Body> => {
  const timeoutMs = target.attemptTimeoutMs ?? defaultTimeoutMs;

  if (hasDeliver(target)) {
    const { deliver, ackOnReturn, ...policy } = target;

    const rawTarget: FanoutTarget<Body> = {
      ...policy,
      deliver: (messages) => {
        const wrapped = messages.map(wrapFanoutMessage);

        return executeBoundedAttempt(
          runner,
          captured,
          { kind: 'fanout', name },
          {
            'durability.entity': 'fanout_delivery',
            'durability.name': name,
            'durability.batch_size': messages.length,
          },
          Effect.suspend(() => deliver(wrapped)),
          timeoutMs
        );
      },
    };

    if (ackOnReturn !== undefined) {
      rawTarget.ackOnReturn = ackOnReturn;
    }

    return rawTarget;
  }

  const { storage, ...policy } = target;

  return {
    ...policy,
    storage: (message) =>
      executeBoundedAttempt(
        runner,
        captured,
        {
          kind: 'fanout_storage',
          name,
          id: message.id,
          attempt: message.attempts,
        },
        {
          'durability.entity': 'fanout_storage',
          'durability.name': name,
          'durability.id': message.id,
          'durability.attempt': message.attempts,
        },
        Effect.suspend(() => storage(message)),
        timeoutMs
      ),
  };
};

/**
 * Creates an Effect-wrapped `DurabilityFanout` attached to the `Scheduler`
 * service in context.
 *
 * Target `deliver`/`storage`, `dlq`, and `onLifecycleEvent` Effects capture
 * their services once at construction time and run each invocation under a
 * fresh `Scope` and root tracing span.
 */
export const make = <
  Body,
  const Targets extends EffectFanoutTargets<Body>,
  DE = never,
  DR = never,
  LE = never,
  LR = never,
>(
  config: FanoutConfig<Body, Targets, DE, DR, LE, LR>
): Effect.Effect<
  EffectFanout<Body, `${Exclude<keyof Targets, symbol>}`>,
  never,
  Scheduler | AttemptServices<EffectFanoutServices<Targets> | DR | LR>
> =>
  Effect.gen(function* () {
    type TargetNames = `${Exclude<keyof Targets, symbol>}`;

    type CapturedServices = AttemptServices<
      EffectFanoutServices<Targets> | DR | LR
    >;

    const scheduler = yield* Scheduler;
    const runner = yield* AttemptRunner;

    const captured = stripTransientContext(
      yield* Effect.context<CapturedServices>()
    );

    const { body: _body, targets, dlq, onLifecycleEvent, ...rest } = config;
    const targetNames = Object.keys(targets);

    // SAFETY: null-prototype map avoids prototype collisions for target IDs.
    const rawTargets = Object.create(null) as Record<
      string,
      FanoutTarget<Body>
    >;

    const defaultTimeoutMs = rest.attemptTimeoutMs ?? defaultFanoutTimeoutMs;

    for (const name of targetNames) {
      // SAFETY: `targets[name]` is a `deliver` or `storage` target whose Effect
      // services are included in `CapturedServices` (aside from per-attempt
      // `Scope` and `ParentSpan`).
      const target = targets[name] as
        | BoundDeliverTarget<Body, CapturedServices>
        | BoundStorageTarget<Body, CapturedServices>;

      rawTargets[name] = wrapTarget(
        name,
        target,
        defaultTimeoutMs,
        runner,
        captured
      );
    }

    const fanoutConfig: DurabilityFanoutConfig<Body> = {
      ...rest,
      scheduler: scheduler.raw,
      targets: rawTargets,
    };

    if (dlq !== undefined) {
      fanoutConfig.dlq = (message) =>
        executeBoundedAttempt(
          runner,
          captured,
          {
            kind: 'fanout_dlq',
            name: 'dlq',
            id: message.id,
            attempt: message.attempts,
          },
          {
            'durability.entity': 'fanout_dlq',
            'durability.name': message.target,
            'durability.id': message.id,
            'durability.attempt': message.attempts,
          },
          Effect.suspend(() => dlq(message)),
          60_000
        );
    }

    if (onLifecycleEvent !== undefined) {
      fanoutConfig.onLifecycleEvent = (event) =>
        executeAttempt(
          runner,
          captured,
          { kind: 'lifecycle', name: 'fanout' },
          {
            'durability.entity': event.entityKind,
            'durability.lifecycle': event.type,
          },
          Effect.suspend(() =>
            // SAFETY: `DurabilityFanout` emits only fanout_delivery and purged
            // lifecycle events matching `DurabilityFanoutEvent`.
            onLifecycleEvent(event as DurabilityFanoutEvent)
          )
        );
    }

    const raw = new DurabilityFanout<Body>(fanoutConfig);

    const handle: EffectFanout<Body, TargetNames> = {
      raw,
      alarm: (info?: AlarmInvocationInfo) =>
        tryDurabilityPromise('fanout.alarm', () => raw.alarm(info)),
      load: tryDurabilityPromise('fanout.load', () => raw.load()),
      enqueue: (messages, options) =>
        tryDurabilityPromise('fanout.enqueue', () => {
          const input = isReadonlyArray(messages) ? [...messages] : messages;

          if (options?.targets === undefined) {
            return raw.enqueue(input);
          }

          return raw.enqueue(input, { targets: options.targets });
        }),
    };

    registerRawHandle(handle, raw);

    return handle;
  });
