import * as v from 'valibot';
import { traceMethods } from '../shared/dev.ts';
import { reportFailure } from '../shared/errors.ts';
import { nextTick } from './cursor.ts';
import { isHeld } from './holds.ts';
import { durabilityScheduleMigrations } from './migrations.ts';
import {
  migrateCapability,
  type DurabilityMigrationResult,
} from '../shared/migrations.ts';
import { isNonEmptyString } from '../shared/predicates.ts';
import {
  assertChannel,
  defaultChannel,
  engineFor,
  type Engine,
} from '../scheduler/index.ts';
import type { DurableTable } from '../shared/storage.ts';
import type {
  ScheduleDefinition,
  ScheduleState,
  DurabilityScheduleConfig,
} from './types.ts';
import {
  runRowSchema,
  timedRowSchema,
  readSchedule,
  writeSchedule,
  firesAt,
} from './store.ts';
import { assertNonNegative, pickJitter, scheduleOptions } from './options.ts';
import { RunEvents } from './events.ts';
import { ScheduleRuns } from './runs.ts';
import { OutcomeDelivery } from './outcomes.ts';

const runsTable: DurableTable = {
  name: 'durability_schedule_runs',
  key: 'scheduled_time',
};

/**
 * Experimental. One recurring schedule per channel of a Durable Object whose
 * ticks start individually tracked, overlapping runs and report each run's
 * outcome at least once, retaining the row until acknowledgement or exhaustion.
 *
 * A tick inserts its run in the transaction that advances the stored next
 * tick, so a tick fires at most once without retaining finished runs. Missed
 * ticks collapse into one run for the earliest missed time.
 */
export class DurabilitySchedule {
  readonly #engine: Engine;
  readonly #channel: string;
  readonly #nextOccurrence: DurabilityScheduleConfig['nextOccurrence'];
  readonly #runs: ScheduleRuns;
  readonly #outcomes: OutcomeDelivery | null;
  /** The loop that keeps an alarm invocation open while work is in flight. */
  #loop: Promise<void> | null = null;
  #woken = false;
  #wakeSleeper: (() => void) | null = null;

  constructor(config: DurabilityScheduleConfig) {
    this.#channel = assertChannel(
      'DurabilitySchedule',
      config.channel ?? defaultChannel
    );

    const { run, onOutcome, delay, ...settings } = scheduleOptions(config);

    const options = {
      ...settings,
      run: run.bind(this),
      delay: (attempt: number) => delay.call(this, attempt),
    };

    this.#nextOccurrence = options.nextOccurrence;

    this.#engine = engineFor(config);

    const events = new RunEvents(
      this.#engine,
      this.#channel,
      config.onLifecycleEvent ?? null
    );

    const wake = () => this.#wake();
    this.#outcomes =
      onOutcome === null
        ? null
        : new OutcomeDelivery(this.#engine, events, wake, {
            ...options,
            onOutcome: onOutcome.bind(this),
          });
    this.#runs = new ScheduleRuns(
      this.#engine,
      events,
      wake,
      options,
      this.#outcomes
    );

    this.#engine.migrateSchema('schedule', durabilityScheduleMigrations);
    this.#engine.registerChannel({
      table: runsTable,
      channelTables: ['durability_schedule'],
      channel: this.#channel,
      helper: 'DurabilitySchedule',
      runDue: () => this.#hold(),
      nextPendingAt: (sql) => this.#nextPendingAt(sql),
      holding: () => this.#loop !== null,
      hasWorkInFlight: () => !this.#isIdle(),
    });
  }

  static migrate(
    context: Pick<DurableObjectState, 'storage'>,
    target?: string | null
  ): DurabilityMigrationResult {
    return migrateCapability(
      context.storage,
      'schedule',
      durabilityScheduleMigrations,
      target
    );
  }

  alarm(info?: AlarmInvocationInfo): Promise<void> {
    return this.#engine.alarm(info);
  }

  /** The stored schedule, or `undefined` when none is set or it was cancelled. */
  get(): ScheduleState | undefined {
    const stored = readSchedule(this.#engine.sql, this.#channel);

    if (stored === undefined || stored.expression === null) {
      return undefined;
    }

    return {
      expression: stored.expression,
      version: stored.version,
      jitterMs: stored.jitter_ms,
      nextAt: stored.next_at ?? undefined,
    };
  }

  /**
   * Stores the schedule and its next tick when `version` is higher than the
   * stored one, and resolves `true` when it did. A lower version is ignored; the
   * same version changes nothing, keeping its stored jitter, but re-arms the
   * alarm if it was lost.
   */
  async set(definition: ScheduleDefinition): Promise<boolean> {
    const { expression, version } = definition;

    if (!isNonEmptyString(expression)) {
      throw new TypeError('Schedule expression must be a non-empty string');
    }

    assertNonNegative('Schedule version', version);
    const jitterMs = pickJitter(definition.jitterMs);

    // Even a no-op transaction reconciles the physical alarm.
    const applied = await this.#engine.transaction((sql) => {
      const stored = readSchedule(sql, this.#channel);

      if (stored !== undefined && stored.version >= version) {
        return false;
      }

      const now = Date.now();
      const nextAt = nextTick(this.#nextOccurrence, expression, now, jitterMs);
      writeSchedule(sql, this.#channel, {
        version,
        expression,
        next_at: nextAt ?? null,
        start_after: now,
        jitter_ms: jitterMs,
      });

      return true;
    });

    this.#wake();

    return applied;
  }

  /**
   * Recomputes the stored next tick with `nextOccurrence`, for when its answers
   * changed for a reason durability can't see, and resolves `true` when the
   * stored next tick changed. Resolves `false` when it didn't, when no schedule
   * is live, or when the stored tick is already due: the alarm fires it, and
   * the advance after it asks `nextOccurrence` again. The search starts from
   * `now - jitterMs`, but never before this version was set. Within that
   * version, a tick whose firing time is still ahead is kept and
   * one whose firing time passed is skipped, not run. The version, the stored
   * jitter, cancellations, and runs are unchanged.
   */
  async reschedule(): Promise<boolean> {
    const changed = await this.#engine.transaction((sql) => {
      const schedule = readSchedule(sql, this.#channel);

      if (schedule === undefined || schedule.expression === null) {
        return false;
      }

      const now = Date.now();
      const dueAt = firesAt(schedule);

      if (dueAt !== undefined && dueAt <= now) {
        return false;
      }

      const nextAt =
        nextTick(
          this.#nextOccurrence,
          schedule.expression,
          now,
          schedule.jitter_ms,
          schedule.start_after
        ) ?? null;

      if (nextAt === schedule.next_at) {
        return false;
      }

      sql.exec(
        'UPDATE durability_schedule SET next_at = ? WHERE channel = ? AND id = 1',
        nextAt,
        this.#channel
      );

      return true;
    });

    if (changed) {
      this.#wake();
    }

    return changed;
  }

  /**
   * Stops future ticks and resolves `true` when a schedule was live. Runs
   * already queued or running still finish and report. With `version`, the
   * cancellation is ignored when the stored version is higher, and is
   * otherwise recorded so a later `set` of that version or lower is ignored.
   */
  async cancel(version?: number): Promise<boolean> {
    if (version !== undefined) {
      assertNonNegative('Schedule version', version);
    }

    return this.#engine.transaction((sql) => {
      const stored = readSchedule(sql, this.#channel);
      const live = stored !== undefined && stored.expression !== null;

      if (version === undefined && !live) {
        return false;
      }

      if (
        version !== undefined &&
        stored !== undefined &&
        stored.version > version
      ) {
        return false;
      }

      writeSchedule(sql, this.#channel, {
        version: version ?? stored?.version ?? 0,
        expression: null,
        next_at: null,
        start_after: 0,
        jitter_ms: 0,
      });

      return live;
    });
  }

  /**
   * A persisted retry needs its own wake even before the failed delivery
   * releases its slot. Otherwise a held run needs the alarm only as its
   * eviction fallback, which the next tick already provides. Counting it only
   * when nothing else is pending keeps a run to one alarm write, instead of
   * arming a fallback when it starts and re-arming the next tick when it ends.
   */
  #nextPendingAt(sql: SqlStorage): number | null {
    const rows = v.parse(
      v.array(timedRowSchema),
      sql
        .exec(
          `SELECT scheduled_time, next_at, attempt FROM durability_schedule_runs
             WHERE channel = ?`,
          this.#channel
        )
        .toArray()
    );

    const held: number[] = [];
    const pending: number[] = [];

    if (this.#outcomes === null) {
      held.push(...this.#runs.active.keys());
    }

    for (const row of rows) {
      if (this.#isHeld(row)) {
        held.push(row.next_at);
      } else {
        pending.push(row.next_at);
      }
    }

    const tick = firesAt(readSchedule(sql, this.#channel));

    if (tick !== undefined) {
      pending.push(tick);
    }

    if (pending.length > 0) {
      return Math.min(...pending);
    }

    return held.length === 0 ? null : Math.min(...held);
  }

  #isHeld(row: { scheduled_time: number; attempt: number }): boolean {
    return (
      this.#outcomes !== null &&
      isHeld(row, this.#runs.active, this.#outcomes.delivering)
    );
  }

  #isIdle(): boolean {
    return (
      this.#runs.active.size === 0 &&
      (this.#outcomes === null || this.#outcomes.delivering.size === 0)
    );
  }

  /**
   * The scheduler's alarm pass for this capability. While runs or deliveries
   * are in flight it stays pending, so the alarm invocation that called it
   * keeps the object in memory; the scheduler hands off to a fresh alarm before
   * the wall-time limit, and that alarm joins the same loop.
   */
  #hold(): Promise<void> {
    this.#wake();

    if (this.#loop !== null) {
      return this.#loop;
    }

    const loop = this.#drive().finally(() => {
      if (this.#loop === loop) {
        this.#loop = null;
      }

      try {
        this.#engine.refreshEarlyAlarm();
      } catch (error) {
        reportFailure('durability.schedule.refresh_failed', {}, error);
      }
    });

    this.#loop = loop;

    return loop;
  }

  async #drive(): Promise<void> {
    for (;;) {
      this.#woken = false;
      // eslint-disable-next-line no-await-in-loop
      await this.#pass();

      if (this.#isIdle()) {
        return;
      }

      // eslint-disable-next-line no-await-in-loop
      await this.#sleep(this.#nextWakeAt());
    }
  }

  async #pass(): Promise<void> {
    if (this.#outcomes === null) {
      await this.#runs.discardUnreported();
    } else {
      await this.#runs.interruptOrphans();
      this.#outcomes.deliverDue(this.#runs.active);
    }

    await this.#runs.startQueued();

    try {
      await this.#runs.tick();
    } finally {
      await this.#runs.startQueued();
    }
  }

  #wake(): void {
    this.#woken = true;

    if (this.#wakeSleeper !== null) {
      this.#wakeSleeper();
    }
  }

  async #sleep(until: number | null): Promise<void> {
    if (this.#woken) {
      return;
    }

    let cancelTimeout: () => void = () => undefined;

    try {
      await new Promise<void>((resolve) => {
        this.#wakeSleeper = resolve;

        if (until !== null) {
          cancelTimeout = this.#engine.timer.schedule(
            resolve,
            until - Date.now()
          );
        }
      });
    } finally {
      cancelTimeout();
      this.#wakeSleeper = null;
    }
  }

  #nextWakeAt(): number | null {
    const sql = this.#engine.sql;

    const times = v
      .parse(
        v.array(runRowSchema),
        sql
          .exec(
            `SELECT * FROM durability_schedule_runs
             WHERE channel = ? AND state IN ('complete', 'errored')`,
            this.#channel
          )
          .toArray()
      )
      .filter((row) => !this.#isHeld(row))
      .map((row) => row.next_at);

    const tick = firesAt(readSchedule(sql, this.#channel));

    if (tick !== undefined) {
      times.push(tick);
    }

    return times.length === 0 ? null : Math.min(...times);
  }
}

traceMethods(DurabilitySchedule.prototype, 'DurabilitySchedule');

export type {
  ScheduleDefinition,
  ScheduleState,
  ScheduledRun,
  ScheduledRunContext,
  ScheduledRunOutcome,
  ScheduledOutcomeDelivery,
  DurabilityScheduleEvent,
  DurabilityScheduleConfig,
} from './types.ts';
