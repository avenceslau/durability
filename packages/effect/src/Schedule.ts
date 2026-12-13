import {
  DurabilitySchedule,
  type DurabilityScheduleConfig,
  type DurabilityScheduleEvent,
  type ScheduleDefinition,
  type ScheduleState,
  type ScheduledOutcomeDelivery,
  type ScheduledRun,
  type ScheduledRunContext,
  type ScheduledRunOutcome,
} from 'durability/experimental';
import { Effect, Option } from 'effect';
import { AttemptRunner } from './AttemptRunner.js';
import type { DurabilityError } from './DurabilityError.js';
import { Scheduler } from './Scheduler.js';
import {
  executeAttempt,
  executeBoundedAttempt,
  registerRawHandle,
  stripTransientContext,
  tryDurabilityPromise,
  tryDurabilitySync,
  type AttemptServices,
} from './internal/bridge.js';

export type {
  DurabilityScheduleEvent,
  ScheduleDefinition,
  ScheduleState,
  ScheduledOutcomeDelivery,
  ScheduledRun,
  ScheduledRunContext,
  ScheduledRunOutcome,
};

/** Configuration for `Schedule.make`. */
export type ScheduleConfig<
  RE = never,
  RR = never,
  OE = never,
  OR = never,
  LE = never,
  LR = never,
> = Omit<
  Extract<DurabilityScheduleConfig, { scheduler: unknown }>,
  'scheduler' | 'context' | 'run' | 'onOutcome' | 'onLifecycleEvent'
> & {
  /**
   * The work of one tick as an Effect. `run.signal` is wired into fiber
   * interruption so exceeding `runTimeoutMs` interrupts the fiber and runs
   * `Scope` and `Effect.onInterrupt` finalizers.
   */
  readonly run: (run: ScheduledRunContext) => Effect.Effect<void, RE, RR>;
  /**
   * Receives each run's outcome at least once as an Effect. Succeeding
   * acknowledges it and deletes the run's row; failing retries with
   * `outcomeRetries`.
   */
  readonly onOutcome: (
    run: ScheduledOutcomeDelivery,
    outcome: ScheduledRunOutcome
  ) => Effect.Effect<void, OE, OR>;
  /** Receives best-effort, non-durable lifecycle metrics events as an Effect. */
  readonly onLifecycleEvent?:
    | ((event: DurabilityScheduleEvent) => Effect.Effect<void, LE, LR>)
    | undefined;
};

/** Effect facade over `DurabilitySchedule`. */
export interface EffectSchedule {
  /** Underlying `DurabilitySchedule` instance for migrations or interop. */
  readonly raw: DurabilitySchedule;
  /** Runs due work across the shared scheduler. */
  readonly alarm: (
    info?: AlarmInvocationInfo
  ) => Effect.Effect<void, DurabilityError>;
  /** Reads the stored schedule. */
  readonly get: Effect.Effect<Option.Option<ScheduleState>, DurabilityError>;
  /** Stores a schedule when its `version` is strictly newer than the stored one. */
  readonly set: (
    definition: ScheduleDefinition
  ) => Effect.Effect<boolean, DurabilityError>;
  /** Recomputes the next tick using `nextOccurrence`. */
  readonly reschedule: Effect.Effect<boolean, DurabilityError>;
  /** Cancels the active schedule, optionally guarded by `version`. */
  readonly cancel: (
    version?: number
  ) => Effect.Effect<boolean, DurabilityError>;
}

/**
 * Creates an Effect-wrapped `DurabilitySchedule` attached to the `Scheduler`
 * service in context.
 *
 * `nextOccurrence` remains synchronous because upstream evaluates it inside a
 * SQLite transaction. `run`, `onOutcome`, and `onLifecycleEvent` capture their
 * services once at construction time and execute each invocation under a fresh
 * `Scope` and root tracing span.
 */
export const make = <
  RE = never,
  RR = never,
  OE = never,
  OR = never,
  LE = never,
  LR = never,
>(
  config: ScheduleConfig<RE, RR, OE, OR, LE, LR>
): Effect.Effect<
  EffectSchedule,
  never,
  Scheduler | AttemptServices<RR | OR | LR>
> =>
  Effect.gen(function* () {
    type CapturedServices = AttemptServices<RR | OR | LR>;

    const scheduler = yield* Scheduler;
    const runner = yield* AttemptRunner;

    const captured = stripTransientContext(
      yield* Effect.context<CapturedServices>()
    );

    const { run, onOutcome, onLifecycleEvent, ...rest } = config;
    const channel = rest.channel ?? 'default';
    const outcomeTimeoutMs = rest.outcomeTimeoutMs ?? 60_000;

    const scheduleConfig: DurabilityScheduleConfig = {
      ...rest,
      scheduler: scheduler.raw,
      run: (ctx) =>
        executeAttempt(
          runner,
          captured,
          {
            kind: 'schedule_run',
            name: channel,
            id: ctx.idempotencyKey,
          },
          {
            'durability.entity': 'scheduled_run',
            'durability.name': channel,
            'durability.id': ctx.idempotencyKey,
          },
          Effect.suspend(() => run(ctx)),
          ctx.signal
        ),
      onOutcome: (delivery, outcome) =>
        executeBoundedAttempt(
          runner,
          captured,
          {
            kind: 'schedule_outcome',
            name: channel,
            id: delivery.idempotencyKey,
            attempt: delivery.attempt,
          },
          {
            'durability.entity': 'scheduled_run_outcome',
            'durability.name': channel,
            'durability.id': delivery.idempotencyKey,
            'durability.attempt': delivery.attempt,
          },
          Effect.suspend(() => onOutcome(delivery, outcome)),
          outcomeTimeoutMs
        ),
    };

    if (onLifecycleEvent !== undefined) {
      scheduleConfig.onLifecycleEvent = (event) =>
        executeAttempt(
          runner,
          captured,
          { kind: 'lifecycle', name: 'schedule' },
          {
            'durability.entity': event.entityKind,
            'durability.lifecycle': event.type,
          },
          Effect.suspend(() => onLifecycleEvent(event))
        );
    }

    const raw = new DurabilitySchedule(scheduleConfig);

    const handle: EffectSchedule = {
      raw,
      alarm: (info?: AlarmInvocationInfo) =>
        tryDurabilityPromise('schedule.alarm', () => raw.alarm(info)),
      get: tryDurabilitySync('schedule.get', () => raw.get()).pipe(
        Effect.map(Option.fromUndefinedOr)
      ),
      set: (definition) =>
        tryDurabilityPromise('schedule.set', () => raw.set(definition)),
      reschedule: tryDurabilityPromise('schedule.reschedule', () =>
        raw.reschedule()
      ),
      cancel: (version) =>
        tryDurabilityPromise('schedule.cancel', () => raw.cancel(version)),
    };

    registerRawHandle(handle, raw);

    return handle;
  });
