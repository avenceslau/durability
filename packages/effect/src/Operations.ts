import {
  Durability,
  type DurabilityConfig,
  type DurabilityOperationEvent,
  type DurableCall,
  type DurableOperationResult,
} from 'durability';
import { Effect } from 'effect';
import type { Context, Scope, Tracer } from 'effect';
import { AttemptRunner, type AttemptRunnerService } from './AttemptRunner.js';
import type { DurabilityError } from './DurabilityError.js';
import { wrapMemoize, type EffectDurableMemoize } from './Memoize.js';
import { Scheduler } from './Scheduler.js';
import {
  assertAllowedNames,
  executeAttempt,
  rawHandleBrand,
  registerRawHandle,
  stripTransientContext,
  toEpochMillis,
  tryDurabilityPromise,
  type AnyEffect,
  type AttemptServices,
  type TimestampInput,
} from './internal/bridge.js';

const reservedOperationNames = new Set(['alarm', 'purgeBefore']);

/** Context passed to an Effect durable operation handler for one attempt. */
export interface EffectDurableCall<Payload> extends Omit<
  DurableCall<Payload>,
  'memoize'
> {
  readonly memoize: EffectDurableMemoize;
}

/** Constraint for a map of Effect durable operation handlers. */
export type EffectOperationHandlers = Record<
  string,
  (...args: never[]) => AnyEffect
>;

/** Payload type extracted from one Effect operation handler. */
export type EffectOperationPayload<Handler> = Handler extends (
  call: EffectDurableCall<infer Payload>
) => AnyEffect
  ? Payload
  : never;

/** Success value type extracted from one Effect operation handler. */
export type EffectOperationSuccess<Handler> = Handler extends (
  ...args: never[]
) => Effect.Effect<infer A, infer _E, infer _R>
  ? A
  : never;

type OperationHandlerServices<Handler> = Handler extends (
  ...args: never[]
) => Effect.Effect<infer _A, infer _E, infer R>
  ? R
  : never;

/** Union of Effect services required by every handler in a map. */
export type EffectOperationServices<Handlers extends EffectOperationHandlers> =
  {
    [Name in Exclude<keyof Handlers, symbol>]: OperationHandlerServices<
      Handlers[Name]
    >;
  }[Exclude<keyof Handlers, symbol>];

/** Promise-returning handler map passed to upstream `Durability`. */
export type OperationPromiseHandlers<Handlers extends EffectOperationHandlers> =
  {
    [Name in Exclude<keyof Handlers, symbol> as `${Name}`]: (
      call: DurableCall<EffectOperationPayload<Handlers[Name]>>
    ) => Promise<EffectOperationSuccess<Handlers[Name]>>;
  };

/** Configuration for `Operations.make`. */
export type OperationsConfig<
  Handlers extends EffectOperationHandlers,
  LE = never,
  LR = never,
> = Omit<
  Extract<
    DurabilityConfig<OperationPromiseHandlers<Handlers>>,
    { scheduler: unknown }
  >,
  'scheduler' | 'context' | 'handlers' | 'onLifecycleEvent'
> & {
  /** Effect operation handlers keyed by the method names they become. */
  readonly handlers: Handlers;
  /** Receives best-effort, non-durable lifecycle metrics events as an Effect. */
  readonly onLifecycleEvent?:
    | ((
        event: DurabilityOperationEvent<OperationPromiseHandlers<Handlers>>
      ) => Effect.Effect<void, LE, LR>)
    | undefined;
};

/** Effect handle for one registered durable operation. */
export type EffectDurableOperation<Handler> = ((input: {
  readonly id: string;
  readonly payload: EffectOperationPayload<Handler>;
}) => Effect.Effect<void, DurabilityError>) & {
  /** Reads the persisted state for an idempotency key. */
  readonly getResult: (
    idempotencyKey: string
  ) => Effect.Effect<
    DurableOperationResult<EffectOperationSuccess<Handler>>,
    DurabilityError
  >;
};

/** Core methods available on every `Operations` handle. */
export interface OperationsCore<Handlers extends EffectOperationHandlers> {
  /** Phantom brand identifying genuine registered `@durability/effect` handles. */
  readonly [rawHandleBrand]: Durability<OperationPromiseHandlers<Handlers>>;
  /** Underlying `Durability` instance for migrations, lifecycle hooks, or interop. */
  readonly raw: Durability<OperationPromiseHandlers<Handlers>>;
  /** Runs due work across the shared scheduler. */
  readonly alarm: (
    info?: AlarmInvocationInfo
  ) => Effect.Effect<void, DurabilityError>;
  /**
   * Destructively deletes operation records created strictly before `before`
   * regardless of status (including pending work) and aborts matching running
   * attempts.
   */
  readonly purgeBefore: (
    before: TimestampInput
  ) => Effect.Effect<number, DurabilityError>;
}

/** Effect facade over `Durability` with typed operation methods. */
export type Operations<Handlers extends EffectOperationHandlers> =
  OperationsCore<Handlers> & {
    readonly [Operation in Exclude<
      keyof Handlers,
      symbol
    >]: EffectDurableOperation<Handlers[Operation]>;
  };

const wrapOperationHandler =
  <Payload, A, E, R>(
    name: string,
    handler: (
      call: EffectDurableCall<Payload>
    ) => Effect.Effect<A, E, R | Scope.Scope | Tracer.ParentSpan>,
    runner: AttemptRunnerService,
    captured: Context.Context<R>
  ) =>
  (call: DurableCall<Payload>): Promise<A> =>
    executeAttempt(
      runner,
      captured,
      {
        kind: 'operation',
        name,
        id: call.id,
        attempt: call.attempt,
      },
      {
        'durability.entity': 'operation',
        'durability.name': name,
        'durability.id': call.id,
        'durability.attempt': call.attempt,
      },
      Effect.suspend(() =>
        handler({
          ...call,
          memoize: wrapMemoize(call.memoize),
        })
      ),
      call.signal
    );

/**
 * Creates Effect-wrapped durable operations attached to the `Scheduler`
 * service in context.
 *
 * Captures the services required by `config.handlers` (and `onLifecycleEvent`)
 * once at construction time, stripping transient `Scope` and `ParentSpan`. Each
 * attempt runs in its own `Scope` and root tracing span.
 */
export const make = <
  const Handlers extends EffectOperationHandlers,
  LE = never,
  LR = never,
>(
  config: OperationsConfig<Handlers, LE, LR>
): Effect.Effect<
  Operations<Handlers>,
  never,
  Scheduler | AttemptServices<EffectOperationServices<Handlers> | LR>
> =>
  Effect.gen(function* () {
    type CapturedServices = AttemptServices<
      EffectOperationServices<Handlers> | LR
    >;

    const scheduler = yield* Scheduler;
    const runner = yield* AttemptRunner;

    const captured = stripTransientContext(
      yield* Effect.context<CapturedServices>()
    );

    const { handlers, onLifecycleEvent, ...rest } = config;
    const names = Object.keys(handlers);

    assertAllowedNames('Operations', names, reservedOperationNames);

    // SAFETY: null-prototype map avoids prototype collisions (e.g. `__proto__`),
    // and `attachHandler` populates every key of `OperationPromiseHandlers`
    // before `durabilityConfig` reads it.
    const promiseHandlers = Object.create(
      null
    ) as OperationPromiseHandlers<Handlers>;

    const attachHandler = <Name extends Exclude<keyof Handlers, symbol>>(
      name: Name
    ): void => {
      type Payload = EffectOperationPayload<Handlers[Name]>;

      type Result = EffectOperationSuccess<Handlers[Name]>;

      // SAFETY: `Handlers[Name]` is an Effect operation handler whose services
      // are included in `CapturedServices` (aside from per-attempt `Scope` and
      // `ParentSpan`).
      const handler = handlers[name] as (
        call: EffectDurableCall<Payload>
      ) => Effect.Effect<
        Result,
        never,
        CapturedServices | Scope.Scope | Tracer.ParentSpan
      >;

      Object.defineProperty(promiseHandlers, `${name}`, {
        value: wrapOperationHandler(`${name}`, handler, runner, captured),
        enumerable: true,
      });
    };

    for (const name of names) {
      // SAFETY: `names` comes from `Object.keys(handlers)` and holds every
      // non-symbol key of `Handlers`.
      attachHandler(name as Exclude<keyof Handlers, symbol>);
    }

    const durabilityConfig: DurabilityConfig<
      OperationPromiseHandlers<Handlers>
    > = {
      ...rest,
      scheduler: scheduler.raw,
      handlers: promiseHandlers,
    };

    if (onLifecycleEvent !== undefined) {
      durabilityConfig.onLifecycleEvent = (event) =>
        executeAttempt(
          runner,
          captured,
          { kind: 'lifecycle', name: 'operations' },
          {
            'durability.entity': event.entityKind,
            'durability.lifecycle': event.type,
          },
          Effect.suspend(() =>
            onLifecycleEvent(
              // SAFETY: `Durability` emits only operation and purge lifecycle
              // events matching `DurabilityOperationEvent`.
              event as DurabilityOperationEvent<
                OperationPromiseHandlers<Handlers>
              >
            )
          )
        );
    }

    const raw = new Durability<OperationPromiseHandlers<Handlers>>(
      durabilityConfig
    );

    // SAFETY: `registerRawHandle` defines `[rawHandleBrand]` on `core` and
    // registers `core -> raw` in the private WeakMap before returning.
    const core = {
      raw,
      alarm: (info?: AlarmInvocationInfo) =>
        tryDurabilityPromise('operations.alarm', () => raw.alarm(info)),
      purgeBefore: (before: TimestampInput) =>
        tryDurabilityPromise('operations.purgeBefore', () =>
          raw.purgeBefore(toEpochMillis(before))
        ),
    } as OperationsCore<Handlers>;

    const attachMethod = <
      Name extends keyof OperationPromiseHandlers<Handlers>,
    >(
      name: Name
    ): void => {
      const rawMethod = raw[name];

      const invoke = (input: Parameters<typeof rawMethod>[0]) =>
        tryDurabilityPromise(`operations.${name}`, () => rawMethod(input));

      const method = Object.assign(invoke, {
        getResult: (idempotencyKey: string) =>
          tryDurabilityPromise(`operations.${name}.getResult`, () =>
            rawMethod.getResult(idempotencyKey)
          ),
      });

      Object.defineProperty(core, name, {
        value: method,
        enumerable: true,
      });
    };

    for (const name of names) {
      // SAFETY: `names` comes from `Object.keys(handlers)` and holds every
      // stringified non-symbol key of `Handlers`.
      attachMethod(name as keyof OperationPromiseHandlers<Handlers>);
    }

    registerRawHandle(core, raw);

    // SAFETY: `attachMethod` defined one `EffectDurableOperation` property on
    // `core` for every key in `Handlers`.
    return core as Operations<Handlers>;
  });
