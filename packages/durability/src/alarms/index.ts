import * as v from 'valibot';
import { traceFunction, traceMethods } from '../shared/dev.js';
import {
  DurableAlarmTimeoutError,
  DurableAttemptsExhaustedError,
  isErrorInstance,
  NonRetryableError,
  reportFailure,
} from '../shared/errors.js';
import {
  createLifecycleHooks,
  type AlarmLifecycleEntity,
  type LifecycleHook,
  type LifecycleHooks,
} from '../shared/lifecycle.js';
import { durabilityNamedAlarmMigrations } from './migrations.js';
import { durabilityMemoMigrations } from '../memoize/migrations.js';
import {
  migrateCapability,
  type DurabilityMigrationResult,
} from '../shared/migrations.js';
import {
  alarmMethodOptionsSchema,
  createPolicyResolver,
  type AlarmMethodPolicy,
  type PolicyResolver,
} from '../shared/policy.js';
import { isFunction } from '../shared/predicates.js';
import {
  isAlarmPeriod,
  nextRunAt,
  periodFor,
  recurringAlarmSchema,
  type RecurringAlarmEntry,
} from './every.js';
import {
  assertChannel,
  defaultChannel,
  engineFor,
  type ActiveExecution,
  type Engine,
} from '../scheduler/index.js';
import {
  createMemoize,
  deleteMemos,
  deleteMemosOfDroppedTable,
} from '../memoize/index.js';
import {
  deleteAttempt,
  updateAttempt,
  type DurableTable,
} from '../shared/storage.js';
import { registerTrackedSource } from '../tracker/source.js';
import type {
  DurableAlarmInfo,
  DurableAlarmHandler,
  DurabilityAlarmsOptions,
  DurabilityAlarmsConfig,
  DurabilityAlarmEvent,
  DurableNamedAlarm,
} from './types.js';
import {
  type AlarmRow,
  alarmsTable,
  upsertOccurrence,
  nextOccurrenceAssignments,
  type ScheduledOccurrence,
  type OccurrenceChange,
  readAlarm,
  scheduleNoLaterThan,
  dueAlarms,
} from './store.js';
import { trackedAlarms } from './tracking.js';

export {
  every,
  type AlarmPeriod,
  type AlarmPeriods,
  type RecurringAlarm,
  type RecurringAlarmInfo,
} from './every.js';

const alarmHandlerSchema = v.union([
  v.custom<DurableAlarmHandler>(isFunction),
  recurringAlarmSchema,
]);

const alarmEntity = (row: AlarmRow): AlarmLifecycleEntity => ({
  entityKind: 'named_alarm',
  alarm: row.name,
  id: row.name,
  generation: row.generation_id,
});

class DurabilityAlarmsCore<Names extends string, Level extends string = never> {
  readonly #engine: Engine;
  readonly #channel: string;
  readonly #table: DurableTable & { channel: string };
  readonly #handlers = new Map<string, DurableAlarmHandler>();
  readonly #recurring = new Map<string, RecurringAlarmEntry>();
  readonly #activity: (() => string) | undefined;
  readonly #policy: PolicyResolver<AlarmMethodPolicy>;
  readonly #lifecycle: LifecycleHooks;
  readonly #emit: LifecycleHooks['emit'];
  readonly #active = new Map<string, ActiveExecution>();

  constructor(config: DurabilityAlarmsConfig<Names, Level>) {
    this.#channel = assertChannel(
      'DurabilityAlarms',
      config.channel ?? defaultChannel
    );
    this.#table = { ...alarmsTable, channel: this.#channel };
    this.#engine = engineFor(config);
    this.#activity = v.parse(
      v.optional(v.custom<() => string>(isFunction)),
      config.activity
    );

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

    this.#policy = createPolicyResolver(
      config,
      methods,
      alarmMethodOptionsSchema
    );
    this.#lifecycle = createLifecycleHooks(
      (hook) => this.#engine.emitter(hook),
      config.onLifecycleEvent
    );
    this.#emit = this.#lifecycle.emit;

    const reserved = new Set(
      Object.getOwnPropertyNames(DurabilityAlarmsCore.prototype)
    );

    for (const name of Object.keys(config.handlers)) {
      if (reserved.has(name)) {
        throw new Error(`"${name}" is reserved by DurabilityAlarms`);
      }

      const method = Object.assign(
        traceFunction(`DurabilityAlarms.${name}`, (scheduledTime: number) =>
          this.#schedule(name, scheduledTime)
        ),
        {
          cancel: traceFunction(`DurabilityAlarms.${name}.cancel`, () =>
            this.#cancel(name)
          ),
        }
      );

      Object.defineProperty(this, name, {
        value: method,
        enumerable: true,
      });
    }

    this.#engine.migrateSchema('namedAlarms', durabilityNamedAlarmMigrations);
    this.#engine.migrateSchema('memos', durabilityMemoMigrations);
    this.#engine.registerChannel({
      table: this.#table,
      channel: this.#channel,
      helper: 'DurabilityAlarms',
      runDue: (now, info) => this.#runDue(now, info),
    });
    registerTrackedSource(this, trackedAlarms(this.#engine, this.#table));
  }

  /** Applies or reverts the `durability_alarms` schema; see {@link migrateCapability}. */
  static migrate(
    context: Pick<DurableObjectState, 'storage'>,
    target?: string | null
  ): DurabilityMigrationResult {
    const result = migrateCapability(
      context.storage,
      'namedAlarms',
      durabilityNamedAlarmMigrations,
      target
    );

    deleteMemosOfDroppedTable(context.storage.sql, alarmsTable);

    return result;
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

    if (listsLevels && this.#activity === undefined) {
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

  /** Runs due named alarms and re-arms the physical alarm. */
  alarm(info?: AlarmInvocationInfo): Promise<void> {
    return this.#engine.alarm(info);
  }

  /**
   * Moves recurring alarms earlier to the periods of `level`, after state
   * changed that `activity` will report on. A pending occurrence that is
   * already sooner, running, or waiting to retry keeps its time; a missing or
   * failed one is scheduled. It never moves an occurrence later: the next
   * settlement reads `activity` and schedules from the level it reports.
   */
  async raiseActivity(level: Level): Promise<void> {
    if (this.#activity === undefined) {
      throw new TypeError('raiseActivity requires the activity option');
    }

    const now = Date.now();

    const scheduled = await this.#engine.transaction((sql) => {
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

    for (const occurrence of scheduled) {
      if (occurrence.replaced) {
        this.#engine.notify(this.#table, occurrence.name);
      }

      this.#emitScheduled(occurrence);
    }
  }

  /**
   * Attaches a best-effort lifecycle hook alongside `onLifecycleEvent` and
   * returns a function that detaches it.
   */
  lifecycle(
    hook: (event: DurabilityAlarmEvent) => void | Promise<void>
  ): () => void {
    // SAFETY: every event this instance emits, from scheduling, alarmEntity
    // attempts, and purges, has entityKind 'named_alarm'.
    return this.#lifecycle.add(hook as LifecycleHook);
  }

  /**
   * Destructively removes named alarm records created strictly before the
   * timestamp, regardless of status, and returns how many were removed.
   */
  async purgeBefore(before: number): Promise<number> {
    const count = await this.#engine.purge(
      this.#table,
      before,
      this.#active,
      'Durable alarm was purged'
    );

    this.#emit({
      type: 'purged',
      entityKind: 'named_alarm',
      timestamp: Date.now(),
      before,
      count,
    });

    return count;
  }

  async #runDue(
    now: number,
    info: AlarmInvocationInfo | undefined
  ): Promise<void> {
    const due = dueAlarms(this.#engine.sql, this.#channel, now);

    // With liveTimers a running occurrence re-arms itself when it settles, so
    // skipping it keeps a long handler from blocking a concurrent alarm pass.
    const pending = this.#engine.liveTimers
      ? due.filter((row) => !this.#active.has(row.name))
      : due;

    const failures: unknown[] = [];
    await this.#engine.runConcurrent(pending, async (row) => {
      try {
        await this.#execute(row, info);
      } catch (error) {
        failures.push(error);
      }
    });

    if (failures.length > 0) {
      throw failures[0];
    }
  }

  async #schedule(name: string, scheduledTime: number): Promise<void> {
    if (!Number.isSafeInteger(scheduledTime) || scheduledTime < 0) {
      throw new RangeError('scheduledTime must be a non-negative safe integer');
    }

    const key = name;
    const generation = crypto.randomUUID();
    const createdAt = Date.now();
    await this.#engine.transaction((sql) => {
      upsertOccurrence(sql, {
        channel: this.#channel,
        name: key,
        generation,
        scheduledTime,
        createdAt,
      });
      // Memoized results belong to the replaced occurrence, never to the new one.
      deleteMemos(sql, this.#table, key);
    });
    // A waiter on the replaced occurrence resolves now instead of at its timeout.
    this.#engine.notify(this.#table, key);
    this.#emitScheduled({ name, generation, scheduledTime, createdAt });
  }

  #emitScheduled(occurrence: ScheduledOccurrence): void {
    this.#emit({
      type: 'scheduled',
      entityKind: 'named_alarm',
      alarm: occurrence.name,
      id: occurrence.name,
      generation: occurrence.generation,
      timestamp: occurrence.createdAt,
      attempt: 0,
      scheduledTime: occurrence.scheduledTime,
    });
  }

  #nextRunAt(name: string, now: number): number | undefined {
    const recurring = this.#recurring.get(name);

    if (recurring === undefined) {
      return undefined;
    }

    try {
      const period = periodFor(recurring.periods, this.#activity?.());

      return period === undefined ? undefined : nextRunAt(period, now);
    } catch (error) {
      // Throwing from settlement would retry a handler that already succeeded.
      reportFailure(
        'durability.alarm.recurrence_failed',
        { channel: this.#channel, name },
        error
      );

      return undefined;
    }
  }

  async #cancel(name: string): Promise<boolean> {
    const generation = await this.#engine.transaction((sql) => {
      const [removed] = sql
        .exec<{ generation_id: string }>(
          `DELETE FROM durability_alarms
           WHERE channel = ? AND name = ? AND status = 'pending'
           RETURNING generation_id`,
          this.#channel,
          name
        )
        .toArray();

      if (removed) {
        deleteMemos(sql, this.#table, name);
      }

      return removed?.generation_id;
    });

    if (generation === undefined) {
      return false;
    }

    const running = this.#active.get(name);

    if (running?.generation === generation) {
      running.controller?.abort(
        new Error(`Durable alarm "${name}" was cancelled`)
      );
    }

    this.#engine.notify(this.#table, name);

    return true;
  }

  #invoke(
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

    const recurring = this.#recurring.get(name);

    if (recurring !== undefined) {
      const level = this.#activity?.();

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

  /**
   * One name never has more than one attempt in progress in this instance. A
   * handler whose attempt timed out may still be running beside the next one.
   */
  async #execute(
    row: AlarmRow,
    platform: AlarmInvocationInfo | undefined
  ): Promise<void> {
    const running = this.#active.get(row.name);

    if (running) {
      return running.settled;
    }

    const name = row.name;
    const policy = this.#policy(name);
    const retryTimeouts = policy.method?.retryTimeouts ?? false;
    let next: ScheduledOccurrence | undefined;

    const replaceWithNextOccurrence = (
      replace: (
        generation: string,
        scheduledTime: number,
        createdAt: number
      ) => boolean
    ): boolean => {
      const createdAt = Date.now();
      const scheduledTime = this.#nextRunAt(name, createdAt);

      if (scheduledTime === undefined) {
        return false;
      }

      const generation = crypto.randomUUID();

      if (!replace(generation, scheduledTime, createdAt)) {
        return false;
      }

      next = { name, generation, scheduledTime, createdAt };

      return true;
    };

    const execution = this.#engine.startExecution({
      table: this.#table,
      key: row.name,
      row,
      label: `named alarm "${name}"`,
      entity: alarmEntity(row),
      active: this.#active,
      policy,
      emit: this.#emit,
      exhaustedError: () =>
        new DurableAttemptsExhaustedError(
          'named alarm',
          name,
          policy.maxAttempts
        ),
      timeoutError: () =>
        new DurableAlarmTimeoutError(name, policy.attemptTimeoutMs),
      invoke: (attempt, signal) => this.#invoke(row, attempt, signal, platform),
      complete: (_result, attempt) => {
        const timestamp = Date.now();
        const sql = this.#engine.sql;

        const ref = {
          key: row.name,
          generation: row.generation_id,
          attempt,
        };

        const replaced = replaceWithNextOccurrence(
          (generation, scheduledTime, createdAt) =>
            updateAttempt(
              sql,
              this.#table,
              ref,
              nextOccurrenceAssignments,
              generation,
              scheduledTime,
              scheduledTime,
              createdAt
            )
        );

        if (replaced) {
          return timestamp;
        }

        return deleteAttempt(sql, this.#table, ref) ? timestamp : undefined;
      },
      // A recurring alarm keeps its cadence: the next occurrence replaces the
      // failed one, whose error stays in the lifecycle events.
      failed: (sql) => {
        replaceWithNextOccurrence(
          (generation, scheduledTime, createdAt) =>
            sql
              .exec(
                `UPDATE durability_alarms SET ${nextOccurrenceAssignments}
                 WHERE channel = ? AND name = ? AND generation_id = ?
                 RETURNING name`,
                generation,
                scheduledTime,
                scheduledTime,
                createdAt,
                this.#channel,
                name,
                row.generation_id
              )
              .toArray().length > 0
        );
      },
      isTerminal: (error) =>
        isErrorInstance(error, DurableAlarmTimeoutError) && !retryTimeouts,
    });

    await execution;

    // A rolled-back settlement or a later replacement leaves another
    // generation in the row, and that one reports its own scheduling.
    if (
      next !== undefined &&
      readAlarm(this.#engine.sql, this.#channel, name)?.generation_id ===
        next.generation
    ) {
      this.#emitScheduled(next);
    }
  }
}

/**
 * Named logical alarms sharing one Durable Object's physical alarm.
 *
 * Every handler becomes a typed scheduling method on the instance. Scheduling
 * a name again replaces its pending occurrence; each occurrence has a stable
 * `idempotencyKey` across retries.
 *
 * @example
 * ```ts
 * class Subscription extends DurableObject<Env> {
 *   private readonly alarms = new DurabilityAlarms({
 *     context: this.ctx,
 *     handlers: {
 *       renew: async ({ idempotencyKey, signal }) => renew(idempotencyKey, signal),
 *     },
 *   });
 *
 *   scheduleRenewal(at: number) {
 *     return this.alarms.renew(at);
 *   }
 *
 *   alarm(info?: AlarmInvocationInfo) {
 *     return this.alarms.alarm(info);
 *   }
 * }
 * ```
 */
export type DurabilityAlarms<
  Names extends string,
  Level extends string = never,
> = DurabilityAlarmsCore<Names, Level> & Record<Names, DurableNamedAlarm>;

/** Any `DurabilityAlarms` instance, without the index signature of `DurabilityAlarms<string>`. */
export type AnyDurabilityAlarms = DurabilityAlarmsCore<string, string>;

export interface DurabilityAlarmsConstructor {
  new <const Names extends string, const Level extends string = never>(
    config: DurabilityAlarmsConfig<Names, Level>
  ): DurabilityAlarms<Names, Level>;
  migrate: typeof DurabilityAlarmsCore.migrate;
}

traceMethods(DurabilityAlarmsCore.prototype, 'DurabilityAlarms');

// SAFETY: the constructor defines a scheduling method for every handler name on
// the instance, members TypeScript cannot declare from a generic name union.
export const DurabilityAlarms =
  DurabilityAlarmsCore as DurabilityAlarmsConstructor;

export type {
  DurableAlarmInfo,
  DurableAlarmHandler,
  DurabilityAlarmsOptions,
  DurabilityAlarmsConfig,
  DurabilityAlarmEvent,
  DurableNamedAlarm,
} from './types.js';
