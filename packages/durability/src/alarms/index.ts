import * as v from 'valibot';
import { isFunction } from '../shared/predicates.ts';
import { traceFunction, traceMethods } from '../shared/dev.ts';
import { DurableAlarmTimeoutError } from './errors.ts';
import {
  DurableAttemptsExhaustedError,
  isErrorInstance,
} from '../shared/errors.ts';
import {
  createLifecycleHooks,
  type AlarmLifecycleEntity,
  type LifecycleHook,
  type LifecycleHooks,
} from '../shared/lifecycle.ts';
import { durabilityNamedAlarmMigrations } from './migrations.ts';
import { durabilityMemoMigrations } from '../memoize/migrations.ts';
import {
  migrateCapability,
  type DurabilityMigrationResult,
} from '../shared/migrations.ts';
import {
  assertChannel,
  defaultChannel,
  engineFor,
  type ActiveExecution,
  type Engine,
} from '../scheduler/index.ts';
import { deleteMemos, deleteMemosOfDroppedTable } from '../memoize/index.ts';
import {
  deleteAttempt,
  updateAttempt,
  type DurableTable,
} from '../shared/storage.ts';
import { registerTrackedSource } from '../tracker/source.ts';
import type {
  DurabilityAlarmsConfig,
  DurabilityAlarmEvent,
  DurableAlarmSnapshot,
  DurableNamedAlarm,
} from './types.ts';
import {
  type AlarmRow,
  alarmsTable,
  upsertOccurrence,
  nextOccurrenceAssignments,
  replaceFailedOccurrence,
  type ScheduledOccurrence,
  readAlarm,
  dueAlarms,
} from './store.ts';
import { trackedAlarms } from './tracking.ts';
import { AlarmOccurrences } from './occurrences.ts';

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
  readonly #occurrences: AlarmOccurrences<Names, Level>;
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

    const activity = v.parse(
      v.optional(v.custom<() => string>(isFunction)),
      config.activity
    );

    this.#occurrences = new AlarmOccurrences(
      this.#engine,
      this.#table,
      config,
      activity === undefined ? null : activity.bind(this)
    );
    this.#lifecycle = createLifecycleHooks(
      (hook) => this.#engine.emitter(hook),
      config.onLifecycleEvent ?? null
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
          inspect: traceFunction(`DurabilityAlarms.${name}.inspect`, () =>
            this.#inspect(name)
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
    const scheduled = await this.#occurrences.scheduleForActivity(level);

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

  #inspect(name: string): DurableAlarmSnapshot | null {
    const row = readAlarm(this.#engine.sql, this.#channel, name);

    if (!row) {
      return null;
    }

    return {
      createdAt: row.created_at,
      scheduledTime: row.scheduled_at,
      attempt: row.attempt,
      lastErrorName: row.last_error_name,
      ...(row.status === 'pending'
        ? { status: 'pending', nextAttemptAt: row.next_attempt_at }
        : { status: 'failed', nextAttemptAt: null }),
    };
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
    const policy = this.#occurrences.policy(name);

    const retryTimeouts =
      policy.method === null ? false : policy.method.retryTimeouts;

    let next: ScheduledOccurrence | undefined;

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
      invoke: (attempt, signal) =>
        this.#occurrences.invoke(row, attempt, signal, platform),
      complete: (_result, attempt) => {
        const timestamp = Date.now();
        const sql = this.#engine.sql;

        const ref = {
          key: row.name,
          generation: row.generation_id,
          attempt,
        };

        const following = this.#occurrences.next(name);

        if (
          following &&
          updateAttempt(
            sql,
            this.#table,
            ref,
            nextOccurrenceAssignments,
            following.generation,
            following.scheduledTime,
            following.scheduledTime,
            following.createdAt
          )
        ) {
          next = following;

          return timestamp;
        }

        return deleteAttempt(sql, this.#table, ref) ? timestamp : undefined;
      },
      // A recurring alarm keeps its cadence: the next occurrence replaces the
      // failed one, whose error stays in the lifecycle events.
      failed: (sql) => {
        const following = this.#occurrences.next(name);

        if (
          following &&
          replaceFailedOccurrence(
            sql,
            this.#channel,
            row.generation_id,
            following
          )
        ) {
          next = following;
        }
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
  DurableAlarmSnapshot,
  DurableNamedAlarm,
} from './types.ts';
