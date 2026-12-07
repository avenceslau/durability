import {
  DurabilityScheduler,
  type AlarmRetryInfo,
  type DurabilityContext,
  type DurabilitySchedulerConfig,
  type DurabilitySchedulerOptions,
} from 'durability';
import { Context, Effect, Layer } from 'effect';
import { AttemptRunner } from './AttemptRunner.js';
import type { DurabilityError } from './DurabilityError.js';
import {
  executeAttempt,
  stripTransientContext,
  tryDurabilityPromise,
  type AttemptServices,
} from './internal/bridge.js';

/** Options for `Scheduler.make` and `Scheduler.layer`. */
export interface SchedulerOptions<E = never, R = never> extends Omit<
  DurabilitySchedulerOptions,
  'onAlarmRetry'
> {
  /** Effect invoked when an alarm pass fails and Durability arms a fallback alarm. */
  readonly onAlarmRetry?:
    | ((info: AlarmRetryInfo) => Effect.Effect<void, E, R>)
    | undefined;
}

/** Shared scheduler service for all Durability helpers on one Durable Object. */
export interface SchedulerService {
  /** Underlying `DurabilityScheduler` for interop with raw Durability helpers. */
  readonly raw: DurabilityScheduler;
  /** Runs due work for every attached helper and re-arms the physical alarm. */
  readonly alarm: (
    info?: AlarmInvocationInfo
  ) => Effect.Effect<void, DurabilityError>;
}

/**
 * Effect service owning a Durable Object's shared `DurabilityScheduler`.
 *
 * Provide it once per Durable Object instance with `Scheduler.layer(this.ctx)`
 * and compose `Operations.make` and `Alarms.make` on top.
 */
export class Scheduler extends Context.Service<Scheduler, SchedulerService>()(
  '@durability/effect/Scheduler'
) {
  /** Builds a `SchedulerService` attached to `context`. */
  static readonly make = <E = never, R = never>(
    context: DurabilityContext,
    options?: SchedulerOptions<E, R>
  ): Effect.Effect<SchedulerService, never, AttemptServices<R>> =>
    Effect.gen(function* () {
      const runner = yield* AttemptRunner;

      const captured = stripTransientContext(
        yield* Effect.context<AttemptServices<R>>()
      );

      const { onAlarmRetry, ...rest } = options ?? {};

      const config: DurabilitySchedulerConfig = {
        ...rest,
        context,
      };

      if (onAlarmRetry !== undefined) {
        config.onAlarmRetry = (info) =>
          executeAttempt(
            runner,
            captured,
            { kind: 'alarm_retry', name: 'alarm' },
            { 'durability.retry_in_ms': info.retryInMs },
            Effect.suspend(() => onAlarmRetry(info))
          );
      }

      const raw = new DurabilityScheduler(config);

      return Scheduler.of({
        raw,
        alarm: (info?: AlarmInvocationInfo) =>
          tryDurabilityPromise('scheduler.alarm', () => raw.alarm(info)),
      });
    });

  /** Layer providing `Scheduler` attached to `context`. */
  static readonly layer = <E = never, R = never>(
    context: DurabilityContext,
    options?: SchedulerOptions<E, R>
  ): Layer.Layer<Scheduler, never, AttemptServices<R>> =>
    Layer.effect(Scheduler, Scheduler.make(context, options));
}

/** Builds a `SchedulerService` attached to `context`. */
export const make = Scheduler.make;

/** Layer providing `Scheduler` attached to `context`. */
export const layer = Scheduler.layer;

/** Runs due work on the `Scheduler` service in context. */
export const alarm = (
  info?: AlarmInvocationInfo
): Effect.Effect<void, DurabilityError, Scheduler> =>
  Scheduler.use((scheduler) => scheduler.alarm(info));
