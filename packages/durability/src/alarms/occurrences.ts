import * as v from 'valibot';
import { NonRetryableError, reportFailure } from '../shared/errors.ts';
import {
  alarmMethodOptionsSchema,
  createPolicyResolver,
  type AlarmMethodPolicy,
  type DurabilityAlarmMethodOptions,
  type PolicyResolver,
} from '../shared/policy.ts';
import { isFunction, isObject } from '../shared/predicates.ts';
import {
  isAlarmPeriod,
  nextRunAt,
  periodFor,
  type AlarmPeriod,
  type RecurringAlarm,
  type RecurringAlarmEntry,
} from './every.ts';
import type { Engine } from '../scheduler/index.ts';
import { createMemoize } from '../memoize/index.ts';
import type { DurableTable } from '../shared/storage.ts';
import type {
  DurableAlarmInfo,
  DurableAlarmHandler,
  DurabilityAlarmsOptions,
  DurabilityAlarmsConfig,
} from './types.ts';
import {
  type AlarmRow,
  type OccurrenceChange,
  type ScheduledOccurrence,
  scheduleNoLaterThan,
} from './store.ts';

const alarmPeriodSchema = v.custom<AlarmPeriod>(isAlarmPeriod);

const recurringAlarmSchema = v.object({
  periods: v.union([
    alarmPeriodSchema,
    v.record(v.string(), alarmPeriodSchema),
  ]),
  run: v.custom<RecurringAlarm['run']>(isFunction),
  // Parsed with the other method policies by createPolicyResolver.
  options: v.optional(v.custom<DurabilityAlarmMethodOptions>(isObject)),
});

const alarmHandlerSchema = v.union([
  v.custom<DurableAlarmHandler>(isFunction),
  recurringAlarmSchema,
]);

export type StoredAlarmHandler = (
  info: DurableAlarmInfo,
  payload: string
) => void | Promise<void>;

export class AlarmOccurrences<Names extends string, Level extends string> {
  readonly #engine: Engine;
  readonly #table: DurableTable & { channel: string };
  readonly #keyed: StoredAlarmHandler | null;
  readonly #handlers = new Map<string, DurableAlarmHandler>();
  readonly #recurring = new Map<string, RecurringAlarmEntry>();
  readonly #activity: (() => string) | null;
  readonly policy: PolicyResolver<AlarmMethodPolicy>;

  constructor(
    engine: Engine,
    table: DurableTable & { channel: string },
    config: DurabilityAlarmsConfig<Names, Level>,
    activity: (() => string) | null,
    keyed: StoredAlarmHandler | null
  ) {
    this.#engine = engine;
    this.#table = table;
    this.#activity = activity;
    this.#keyed = keyed;

    const methods: NonNullable<DurabilityAlarmsOptions['methods']> = {
      ...config.methods,
    };

    for (const [name, value] of Object.entries<unknown>(config.handlers)) {
      const handler = v.parse(alarmHandlerSchema, value);

      if (isFunction(handler)) {
        this.#handlers.set(name, handler);
        continue;
      }

      this.#addRecurring(name, handler, methods);
    }

    this.policy = createPolicyResolver(
      config,
      methods,
      alarmMethodOptionsSchema
    );
  }

  #addRecurring(
    name: string,
    recurring: v.InferOutput<typeof recurringAlarmSchema>,
    methods: NonNullable<DurabilityAlarmsOptions['methods']>
  ): void {
    const { periods, run, options } = recurring;

    const listsLevels =
      !isAlarmPeriod(periods) &&
      Object.keys(periods).some((level) => level !== '*');

    if (listsLevels && this.#activity === null) {
      throw new TypeError(
        `Named alarm "${name}" lists activity levels but no activity is configured`
      );
    }

    if (options !== undefined) {
      if (methods[name] !== undefined) {
        throw new TypeError(
          `Named alarm "${name}" sets options in both every() and methods`
        );
      }

      methods[name] = options;
    }

    this.#recurring.set(name, {
      periods: isAlarmPeriod(periods)
        ? periods
        : new Map(Object.entries(periods)),
      run,
    });
  }

  scheduleForActivity(level: Level): Promise<OccurrenceChange[]> {
    if (this.#activity === null) {
      throw new TypeError('raiseActivity requires the activity option');
    }

    const now = Date.now();

    return this.#engine.transaction((sql) => {
      const changes: OccurrenceChange[] = [];

      for (const [name, { periods }] of this.#recurring) {
        const period = periodFor(periods, level);

        if (period === undefined) {
          continue;
        }

        const change = scheduleNoLaterThan(
          this.#table,
          sql,
          name,
          nextRunAt(period, now),
          now
        );

        if (change !== undefined) {
          changes.push(change);
        }
      }

      return changes;
    });
  }

  next(name: string): ScheduledOccurrence | null {
    const createdAt = Date.now();
    const scheduledTime = this.#nextRunAt(name, createdAt);

    if (scheduledTime === null) {
      return null;
    }

    return {
      name,
      generation: crypto.randomUUID(),
      scheduledTime,
      createdAt,
    };
  }

  #nextRunAt(name: string, now: number): number | null {
    const recurring = this.#recurring.get(name);

    if (recurring === undefined) {
      return null;
    }

    try {
      const level = this.#activity === null ? undefined : this.#activity();
      const period = periodFor(recurring.periods, level);

      return period === undefined ? null : nextRunAt(period, now);
    } catch (error) {
      // Throwing from settlement would retry a handler that already succeeded.
      reportFailure(
        'durability.alarm.recurrence_failed',
        { channel: this.#table.channel, name },
        error
      );

      return null;
    }
  }

  invoke(
    row: AlarmRow,
    attempt: number,
    signal: AbortSignal,
    platform: AlarmInvocationInfo | undefined
  ): void | Promise<void> {
    const name = row.name;

    const alarmInfo: DurableAlarmInfo = {
      name,
      scheduledTime: row.scheduled_at,
      attempt,
      isRetry: attempt > 1,
      retryCount: attempt - 1,
      idempotencyKey: `durability-alarm:v1:${row.generation_id}`,
      signal,
      memoize: createMemoize(this.#engine.sql, this.#table, {
        key: name,
        generation: row.generation_id,
        attempt,
      }),
      platform,
    };

    if (row.payload !== null) {
      if (!this.#keyed) {
        throw new NonRetryableError(
          'No keyed alarm handler registered for this channel'
        );
      }

      return this.#keyed(alarmInfo, row.payload);
    }

    const recurring = this.#recurring.get(name);

    if (recurring !== undefined) {
      const level = this.#activity === null ? undefined : this.#activity();

      if (periodFor(recurring.periods, level) === undefined) {
        return undefined;
      }

      return recurring.run({ ...alarmInfo, level });
    }

    const handler = this.#handlers.get(name);

    if (!handler) {
      throw new NonRetryableError(
        `No named alarm handler registered for "${name}"`
      );
    }

    return handler(alarmInfo);
  }
}
