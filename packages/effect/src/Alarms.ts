import {
  DurabilityAlarms,
  every as rawEvery,
  type AlarmPeriod,
  type AlarmPeriods,
  type DurabilityAlarmEvent,
  type DurabilityAlarmMethodOptions,
  type DurabilityAlarmsConfig,
  type DurableAlarmHandler,
  type DurableAlarmInfo,
  type RecurringAlarm,
  type RecurringAlarmInfo,
} from 'durability';
import { Duration, Effect, Predicate } from 'effect';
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
  toPeriodMillis,
  tryDurabilityPromise,
  type AttemptServices,
  type TimestampInput,
} from './internal/bridge.js';

const reservedAlarmNames = new Set(['alarm', 'raiseActivity', 'purgeBefore']);

const recurringAlarmBrand: unique symbol = Symbol(
  '@durability/effect/Alarms/RecurringAlarm'
);

/**
 * Period until the next recurring alarm occurrence, or a jitter function
 * returning one.
 *
 * Accepts millisecond numbers, Effect `Duration` values (such as
 * `Duration.minutes(5)`), string durations (such as `'30 seconds'`), tuples,
 * or `() => Duration.Input` thunks. Plain object literals are reserved for
 * activity-level maps (`{ active: '5 seconds', idle: '1 minute' }`).
 */
export type EffectAlarmPeriod =
  | Exclude<Duration.Input, Duration.DurationObject | 'Infinity' | '-Infinity'>
  | (() => Duration.Input);

/** One period for every activity level, or periods keyed by activity level. */
export type EffectAlarmPeriods =
  | EffectAlarmPeriod
  | Readonly<Record<string, EffectAlarmPeriod>>;

/** Information passed to a named alarm Effect handler for one attempt. */
export interface EffectDurableAlarmInfo extends Omit<
  DurableAlarmInfo,
  'memoize'
> {
  readonly memoize: EffectDurableMemoize;
}

/** Information passed to a recurring alarm Effect handler, including the active level. */
export interface EffectRecurringAlarmInfo<
  Level extends string | undefined,
> extends EffectDurableAlarmInfo {
  readonly level: Level;
}

type PeriodLevels<Periods> = Periods extends EffectAlarmPeriod
  ? never
  : keyof Periods & string;

type RunLevel<Periods> = Periods extends EffectAlarmPeriod
  ? string | undefined
  : '*' extends keyof Periods
    ? string | undefined
    : keyof Periods & string;

/** Recurring alarm descriptor built by `Alarms.every`. */
export interface EffectRecurringAlarm<
  Level extends string = string,
  E = never,
  R = never,
> {
  readonly [recurringAlarmBrand]: true;
  readonly periods: EffectAlarmPeriods;
  readonly options: DurabilityAlarmMethodOptions | undefined;
  readonly run: (
    info: EffectRecurringAlarmInfo<string | undefined>
  ) => Effect.Effect<void, E, R>;
  /** Type-only: the levels `periods` lists, checked against `activity`. */
  readonly levels?: readonly Level[];
}

/** One-shot Effect alarm handler. */
export type EffectAlarmHandler = (
  info: EffectDurableAlarmInfo
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
) => Effect.Effect<void, any, any>;

/** Map of one-shot or recurring Effect alarm handlers. */
export type EffectAlarmHandlers<Level extends string = never> = Record<
  string,
  | EffectAlarmHandler
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  | EffectRecurringAlarm<NoInfer<Level> | '*', any, any>
>;

const reservedActivityLevels = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

type AlarmHandlerServices<Handler> = Handler extends (
  info: EffectDurableAlarmInfo
) => Effect.Effect<void, infer _E, infer R>
  ? R
  : Handler extends EffectRecurringAlarm<infer _L, infer _E, infer R>
    ? R
    : never;

/** Union of Effect services required by every alarm handler in a map. */
export type EffectAlarmServices<Handlers extends Record<string, unknown>> = {
  [Name in Exclude<keyof Handlers, symbol>]: AlarmHandlerServices<
    Handlers[Name]
  >;
}[Exclude<keyof Handlers, symbol>];

/** Configuration for `Alarms.make`. */
export type AlarmsConfig<
  Handlers extends EffectAlarmHandlers<Level>,
  Level extends string = never,
  LE = never,
  LR = never,
> = Omit<
  Extract<
    DurabilityAlarmsConfig<`${Exclude<keyof Handlers, symbol>}`, Level>,
    { scheduler: unknown }
  >,
  'scheduler' | 'context' | 'handlers' | 'methods' | 'onLifecycleEvent'
> & {
  /** Alarm handlers keyed by the scheduling method names they become. */
  readonly handlers: Handlers;
  /** Execution policy overrides keyed by alarm name. */
  readonly methods?: Partial<
    Record<
      `${Exclude<keyof NoInfer<Handlers>, symbol>}`,
      DurabilityAlarmMethodOptions
    >
  >;
  /** Receives best-effort, non-durable lifecycle metrics events as an Effect. */
  readonly onLifecycleEvent?:
    | ((event: DurabilityAlarmEvent) => Effect.Effect<void, LE, LR>)
    | undefined;
};

/** Effect handle for one named alarm: call to schedule, read `.cancel` to cancel. */
export type EffectDurableNamedAlarm = ((
  scheduledTime: TimestampInput
) => Effect.Effect<void, DurabilityError>) & {
  /** Deletes the pending occurrence and aborts any running attempt. */
  readonly cancel: Effect.Effect<boolean, DurabilityError>;
};

/** Core methods available on every `Alarms` handle. */
export interface AlarmsCore<
  Names extends string,
  Level extends string = never,
> {
  /** Phantom brand identifying genuine registered `@durability/effect` handles. */
  readonly [rawHandleBrand]: DurabilityAlarms<Names, Level>;
  /** Underlying `DurabilityAlarms` instance for migrations, lifecycle hooks, or interop. */
  readonly raw: DurabilityAlarms<Names, Level>;
  /** Runs due work across the shared scheduler. */
  readonly alarm: (
    info?: AlarmInvocationInfo
  ) => Effect.Effect<void, DurabilityError>;
  /** Raises activity to `level`, accelerating recurring alarms whose period shortened. */
  readonly raiseActivity: (
    level: Level
  ) => Effect.Effect<void, DurabilityError>;
  /**
   * Destructively deletes alarm records created strictly before `before`
   * regardless of status (including pending occurrences) and aborts matching
   * running attempts.
   */
  readonly purgeBefore: (
    before: TimestampInput
  ) => Effect.Effect<number, DurabilityError>;
}

/** Effect facade over `DurabilityAlarms` with typed scheduling methods. */
export type Alarms<
  Names extends string,
  Level extends string = never,
  FacadeKeys extends string | number = Names,
> = AlarmsCore<Names, Level> & Record<FacadeKeys, EffectDurableNamedAlarm>;

const isEffectDuration = (
  value: EffectAlarmPeriods
): value is Duration.Duration =>
  Duration.isDuration(value) &&
  Predicate.hasProperty(value, '~effect/Duration') &&
  value['~effect/Duration'] === '~effect/Duration';

const isEffectAlarmPeriod = (
  periods: EffectAlarmPeriods
): periods is EffectAlarmPeriod =>
  Predicate.isNumber(periods) ||
  Predicate.isBigInt(periods) ||
  Predicate.isString(periods) ||
  Predicate.isFunction(periods) ||
  isEffectDuration(periods) ||
  Array.isArray(periods);

const isEffectRecurringAlarm = <E, R>(
  value:
    | ((info: EffectDurableAlarmInfo) => Effect.Effect<void, E, R>)
    | EffectRecurringAlarm<string, E, R>
): value is EffectRecurringAlarm<string, E, R> =>
  Predicate.isObject(value) && recurringAlarmBrand in value;

const toRawPeriod = (period: EffectAlarmPeriod): AlarmPeriod => {
  if (Predicate.isFunction(period)) {
    return () => toPeriodMillis(period());
  }

  return toPeriodMillis(period);
};

const toRawPeriods = (periods: EffectAlarmPeriods): AlarmPeriods => {
  if (isEffectAlarmPeriod(periods)) {
    return toRawPeriod(periods);
  }

  // SAFETY: null-prototype map avoids prototype collisions for level keys.
  const mapped = Object.create(null) as Record<string, AlarmPeriod>;

  for (const [level, period] of Object.entries(periods)) {
    if (reservedActivityLevels.has(level)) {
      throw new RangeError(
        `every() activity level "${level}" is reserved and cannot be used`
      );
    }

    mapped[level] = toRawPeriod(period);
  }

  return mapped;
};

const wrapAlarmHandler =
  <E, R>(
    name: string,
    handler: (
      info: EffectDurableAlarmInfo
    ) => Effect.Effect<void, E, R | Scope.Scope | Tracer.ParentSpan>,
    runner: AttemptRunnerService,
    captured: Context.Context<R>
  ): DurableAlarmHandler =>
  (info) =>
    executeAttempt(
      runner,
      captured,
      {
        kind: 'alarm',
        name,
        id: info.idempotencyKey,
        attempt: info.attempt,
      },
      {
        'durability.entity': 'named_alarm',
        'durability.name': name,
        'durability.id': info.idempotencyKey,
        'durability.attempt': info.attempt,
      },
      Effect.suspend(() =>
        handler({
          ...info,
          memoize: wrapMemoize(info.memoize),
        })
      ),
      info.signal
    );

const wrapRecurringHandler = <E, R>(
  name: string,
  recurring: EffectRecurringAlarm<
    string,
    E,
    R | Scope.Scope | Tracer.ParentSpan
  >,
  runner: AttemptRunnerService,
  captured: Context.Context<R>
): RecurringAlarm<string> =>
  rawEvery(
    toRawPeriods(recurring.periods),
    (info: RecurringAlarmInfo<string | undefined>) =>
      executeAttempt(
        runner,
        captured,
        {
          kind: 'alarm',
          name,
          id: info.idempotencyKey,
          attempt: info.attempt,
        },
        {
          'durability.entity': 'named_alarm',
          'durability.name': name,
          'durability.id': info.idempotencyKey,
          'durability.attempt': info.attempt,
        },
        Effect.suspend(() =>
          recurring.run({
            ...info,
            memoize: wrapMemoize(info.memoize),
          })
        ),
        info.signal
      ),
    recurring.options
  );

/**
 * Declares a recurring named alarm whose handler is an Effect.
 *
 * Accepts Effect `Duration.Input` values (such as `'30 seconds'` or
 * `Duration.minutes(5)`), plain millisecond numbers, or `() => Duration.Input`
 * jitter functions, either as a single period or keyed by activity level.
 */
export const every = <
  const Periods extends EffectAlarmPeriods,
  E = never,
  R = never,
>(
  periods: Periods,
  run: (
    info: EffectRecurringAlarmInfo<RunLevel<Periods>>
  ) => Effect.Effect<void, E, R>,
  options?: DurabilityAlarmMethodOptions
): EffectRecurringAlarm<PeriodLevels<Periods>, E, R> => {
  // Validate non-function periods eagerly to match upstream `every()`.
  toRawPeriods(periods);

  return {
    [recurringAlarmBrand]: true,
    periods,
    options,
    // SAFETY: `RunLevel<Periods>` narrows `string | undefined` based on the
    // declared period keys, which Durability enforces at runtime.
    run: run as (
      info: EffectRecurringAlarmInfo<string | undefined>
    ) => Effect.Effect<void, E, R>,
  };
};

/**
 * Creates Effect-wrapped named alarms attached to the `Scheduler` service in
 * context.
 *
 * `activity`, when supplied, remains a synchronous non-throwing function
 * because upstream Durability calls it inside SQLite transactions.
 */
export const make = <
  const Handlers extends EffectAlarmHandlers<Level>,
  const Level extends string = never,
  LE = never,
  LR = never,
>(
  config: AlarmsConfig<Handlers, Level, LE, LR>
): Effect.Effect<
  Alarms<
    `${Exclude<keyof Handlers, symbol>}`,
    Level,
    Exclude<keyof Handlers, symbol>
  >,
  never,
  Scheduler | AttemptServices<EffectAlarmServices<Handlers> | LR>
> =>
  Effect.gen(function* () {
    type Names = `${Exclude<keyof Handlers, symbol>}`;

    type FacadeKeys = Exclude<keyof Handlers, symbol>;

    type CapturedServices = AttemptServices<EffectAlarmServices<Handlers> | LR>;

    const scheduler = yield* Scheduler;
    const runner = yield* AttemptRunner;

    const captured = stripTransientContext(
      yield* Effect.context<CapturedServices>()
    );

    const { handlers, onLifecycleEvent, ...rest } = config;
    const names = Object.keys(handlers);

    assertAllowedNames('Alarms', names, reservedAlarmNames);

    // SAFETY: null-prototype map avoids prototype collisions (e.g. `__proto__`).
    const rawHandlers = Object.create(null) as Record<
      string,
      DurableAlarmHandler | RecurringAlarm<string>
    >;

    for (const name of names) {
      // SAFETY: `handlers[name]` is either a one-shot Effect alarm handler or
      // an `EffectRecurringAlarm` whose services are in `CapturedServices`
      // (aside from per-attempt `Scope` and `ParentSpan`).
      const value = handlers[name] as
        | ((
            info: EffectDurableAlarmInfo
          ) => Effect.Effect<
            void,
            never,
            CapturedServices | Scope.Scope | Tracer.ParentSpan
          >)
        | EffectRecurringAlarm<
            string,
            never,
            CapturedServices | Scope.Scope | Tracer.ParentSpan
          >;

      rawHandlers[name] = isEffectRecurringAlarm(value)
        ? wrapRecurringHandler(name, value, runner, captured)
        : wrapAlarmHandler(name, value, runner, captured);
    }

    const alarmsConfig: DurabilityAlarmsConfig<Names, Level> = {
      ...rest,
      scheduler: scheduler.raw,
      // SAFETY: `rawHandlers` maps every key of `Handlers` to its wrapped
      // Promise alarm handler or `RecurringAlarm`.
      handlers: rawHandlers as DurabilityAlarmsConfig<Names, Level>['handlers'],
    };

    if (onLifecycleEvent !== undefined) {
      alarmsConfig.onLifecycleEvent = (event) =>
        executeAttempt(
          runner,
          captured,
          { kind: 'lifecycle', name: 'alarms' },
          {
            'durability.entity': event.entityKind,
            'durability.lifecycle': event.type,
          },
          Effect.suspend(() =>
            // SAFETY: `DurabilityAlarms` emits only named-alarm and purge
            // events matching `DurabilityAlarmEvent`.
            onLifecycleEvent(event as DurabilityAlarmEvent)
          )
        );
    }

    const raw = new DurabilityAlarms<Names, Level>(alarmsConfig);

    // SAFETY: `registerRawHandle` defines `[rawHandleBrand]` on `core` and
    // registers `core -> raw` in the private WeakMap before returning.
    const core = {
      raw,
      alarm: (info?: AlarmInvocationInfo) =>
        tryDurabilityPromise('alarms.alarm', () => raw.alarm(info)),
      raiseActivity: (level: Level) =>
        tryDurabilityPromise('alarms.raiseActivity', () =>
          raw.raiseActivity(level)
        ),
      purgeBefore: (before: TimestampInput) =>
        tryDurabilityPromise('alarms.purgeBefore', () =>
          raw.purgeBefore(toEpochMillis(before))
        ),
    } as AlarmsCore<Names, Level>;

    for (const name of names) {
      // SAFETY: upstream `DurabilityAlarms` attaches a scheduling method for
      // every key in `handlers`.
      const rawMethod = raw[name as Names];

      const schedule = (scheduledTime: TimestampInput) =>
        tryDurabilityPromise(`alarms.${name}`, () =>
          rawMethod(toEpochMillis(scheduledTime))
        );

      const method = Object.assign(schedule, {
        cancel: tryDurabilityPromise(`alarms.${name}.cancel`, () =>
          rawMethod.cancel()
        ),
      });

      Object.defineProperty(core, name, {
        value: method,
        enumerable: true,
      });
    }

    registerRawHandle(core, raw);

    // SAFETY: `core` defines `AlarmsCore` plus one `EffectDurableNamedAlarm`
    // property for every non-symbol key in `Handlers`.
    return core as Alarms<Names, Level, FacadeKeys>;
  });
