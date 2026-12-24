import type { SerializedError } from '../shared/errors.ts';
import { assertPositiveInteger } from '../shared/policy.ts';
import { isFunction } from '../shared/predicates.ts';

/** The Durable Object state durability needs: storage plus optional `waitUntil`. */
export type DurabilityContext = Pick<DurableObjectState, 'storage'> &
  Partial<Pick<DurableObjectState, 'waitUntil'>>;

/** Options for the scheduler shared by every durability helper in one Durable Object. */
export type DurabilitySchedulerOptions = {
  /** Maximum handlers running at once across eager operations and alarm work. Defaults to 10. */
  alarmConcurrency?: number;
  /** Physical-alarm delay from 1 to 15 seconds. Defaults to 15 seconds. */
  alarmMinDelayMs?: number;
  /** Time before a running alarm hands unfinished work to a new alarm. Defaults to 14 minutes. */
  alarmHandoffMs?: number;
  /**
   * Experimental. Start due work from in-memory timers at its exact scheduled
   * time, independent of `alarmMinDelayMs`, and let newly due work run without
   * waiting behind long-running handlers. The physical alarm stays armed as the
   * eviction fallback. Off by default.
   */
  liveTimers?: boolean;
  /**
   * Called each time an alarm run fails and the scheduler re-arms its own
   * fallback alarm instead of letting the platform retry, for example to send
   * the error to an external service. Best effort: it runs after the fallback is
   * armed, a returned promise is passed to `waitUntil`, and a throw or rejection
   * is only logged, so it never changes scheduling.
   */
  onAlarmRetry?: (info: AlarmRetryInfo) => void | Promise<void>;
};

/** Details of a failed alarm run passed to `onAlarmRetry`. */
export type AlarmRetryInfo = {
  error: SerializedError;
  /** Delay until the re-armed fallback alarm fires. */
  retryInMs: number;
  /** The platform's retry count for this alarm invocation, when it provided one. */
  retryCount?: number;
  /** Whether the platform marked this invocation as a retry, when it provided one. */
  isRetry?: boolean;
  /** The owning Durable Object's ID, when the context carries one. */
  objectId?: string;
};

/** Configuration for a scheduler shared by several helpers. */
export type DurabilitySchedulerConfig = DurabilitySchedulerOptions & {
  context: DurabilityContext;
};

const minAlarmDelayMs = 1_000;
const defaultAlarmConcurrency = 10;

const schedulerOptionKeys = [
  'alarmConcurrency',
  'alarmMinDelayMs',
  'alarmHandoffMs',
  'liveTimers',
  'onAlarmRetry',
] as const satisfies ReadonlyArray<keyof DurabilitySchedulerOptions>;

const maxAlarmDelayMs = 15_000;
const defaultAlarmMinDelayMs = 15_000;
const defaultAlarmHandoffMs = 14 * 60_000;

export class SchedulerOptions {
  alarmConcurrency = defaultAlarmConcurrency;
  alarmMinDelayMs = defaultAlarmMinDelayMs;
  alarmHandoffMs = defaultAlarmHandoffMs;
  liveTimers = false;
  onAlarmRetry: NonNullable<DurabilitySchedulerOptions['onAlarmRetry']> | null =
    null;
  // Only options someone set can conflict; an omitted one takes any value.
  private explicitOptions: DurabilitySchedulerOptions = {};

  merge(options: DurabilitySchedulerOptions): void {
    const merged: DurabilitySchedulerOptions = { ...this.explicitOptions };

    for (const key of schedulerOptionKeys) {
      const supplied = options[key];

      if (supplied === undefined) {
        continue;
      }

      const current = this.explicitOptions[key];

      if (current !== undefined && current !== supplied) {
        throw new Error(
          `Scheduler option "${key}" is already set to a different value for this Durable Object`
        );
      }

      Object.assign(merged, { [key]: supplied });
    }

    const alarmConcurrency = merged.alarmConcurrency ?? defaultAlarmConcurrency;
    const alarmMinDelayMs = merged.alarmMinDelayMs ?? defaultAlarmMinDelayMs;
    const alarmHandoffMs = merged.alarmHandoffMs ?? defaultAlarmHandoffMs;

    if (merged.onAlarmRetry !== undefined && !isFunction(merged.onAlarmRetry)) {
      throw new TypeError('onAlarmRetry must be a function');
    }

    assertPositiveInteger('alarmConcurrency', alarmConcurrency);
    assertPositiveInteger('alarmMinDelayMs', alarmMinDelayMs);

    if (
      alarmMinDelayMs < minAlarmDelayMs ||
      alarmMinDelayMs > maxAlarmDelayMs
    ) {
      throw new RangeError(
        `alarmMinDelayMs must be between ${minAlarmDelayMs} and ${maxAlarmDelayMs}`
      );
    }

    assertPositiveInteger('alarmHandoffMs', alarmHandoffMs);

    this.alarmConcurrency = alarmConcurrency;
    this.alarmMinDelayMs = alarmMinDelayMs;
    this.alarmHandoffMs = alarmHandoffMs;
    this.liveTimers = merged.liveTimers ?? false;
    this.onAlarmRetry = merged.onAlarmRetry ?? null;
    this.explicitOptions = merged;
  }
}
