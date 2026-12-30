import * as v from 'valibot';
import { reportFailure, serializeError } from '../shared/errors.ts';
import {
  ScheduledRunInterruptedError,
  ScheduledRunTimeoutError,
} from './errors.ts';
import { nextTick } from './cursor.ts';
import type { Engine } from '../scheduler/index.ts';
import type {
  ScheduledRun,
  ScheduledRunOutcome,
  DurabilityScheduleEvent,
  DurabilityScheduleConfig,
} from './types.ts';
import {
  dueRowSchema,
  readSchedule,
  firesAt,
  scheduledTimes,
  unreportedRowSchema,
  type DueRow,
} from './store.ts';
import type { ScheduleOptions } from './options.ts';
import type { RunEvents } from './events.ts';
import type { OutcomeDelivery } from './outcomes.ts';

export class ScheduleRuns {
  readonly #engine: Engine;
  readonly #events: RunEvents;
  readonly #wake: () => void;

  readonly #outcomes: OutcomeDelivery | null;
  readonly #nextOccurrence: DurabilityScheduleConfig['nextOccurrence'];
  readonly #run: DurabilityScheduleConfig['run'];
  readonly #maxConcurrentRuns: number;
  readonly #runTimeoutMs: number;

  /** A settled run holds its slot until the handler also returns. */
  readonly #active = new Map<number, 'running' | 'settled'>();

  constructor(
    engine: Engine,
    events: RunEvents,
    wake: () => void,
    options: Pick<
      ScheduleOptions,
      'nextOccurrence' | 'run' | 'maxConcurrentRuns' | 'runTimeoutMs'
    >,
    outcomes: OutcomeDelivery | null
  ) {
    this.#engine = engine;
    this.#events = events;
    this.#wake = wake;
    this.#outcomes = outcomes;
    this.#nextOccurrence = options.nextOccurrence;
    this.#run = options.run;
    this.#maxConcurrentRuns = options.maxConcurrentRuns;
    this.#runTimeoutMs = options.runTimeoutMs;
  }

  get active(): ReadonlyMap<number, 'running' | 'settled'> {
    return this.#active;
  }

  /**
   * A row marked running that no slot in this instance holds outlived the
   * instance that started it, so it is reported as errored instead of re-run.
   */
  async interruptOrphans(): Promise<void> {
    const orphans = (sql: SqlStorage): number[] =>
      scheduledTimes(
        sql.exec(
          `SELECT scheduled_time FROM durability_schedule_runs
           WHERE channel = ? AND state = 'running'`,
          this.#events.channel
        )
      ).filter((time) => !this.#active.has(time));

    if (orphans(this.#engine.sql).length === 0) {
      return;
    }

    const error = serializeError(new ScheduledRunInterruptedError());

    const interrupted = await this.#engine.transaction((sql) => {
      const times = orphans(sql);
      const now = Date.now();

      for (const time of times) {
        sql.exec(
          `UPDATE durability_schedule_runs
           SET state = 'errored', error = ?, next_at = ?, attempt = 0
           WHERE channel = ? AND scheduled_time = ?`,
          JSON.stringify(error),
          now,
          this.#events.channel,
          time
        );
      }

      return times;
    });

    for (const time of interrupted) {
      this.#events.emit({
        ...this.#events.entity(time),
        type: 'settled',
        outcome: 'errored',
        error,
      });
    }
  }

  async discardUnreported(): Promise<void> {
    const hasUnreported =
      this.#engine.sql
        .exec(
          `SELECT 1 FROM durability_schedule_runs
           WHERE channel = ? AND state != 'queued'
           LIMIT 1`,
          this.#events.channel
        )
        .toArray().length > 0;

    if (!hasUnreported) {
      return;
    }

    const discarded = await this.#engine.transaction((sql) =>
      v.parse(
        v.array(unreportedRowSchema),
        sql
          .exec(
            `DELETE FROM durability_schedule_runs
             WHERE channel = ? AND state != 'queued'
             RETURNING scheduled_time, state`,
            this.#events.channel
          )
          .toArray()
      )
    );

    for (const row of discarded) {
      if (row.state === 'running') {
        this.#events.emit({
          ...this.#events.entity(row.scheduled_time),
          type: 'settled',
          outcome: 'errored',
          error: serializeError(new ScheduledRunInterruptedError()),
        });
      }
    }
  }

  async tick(): Promise<void> {
    const dueAt = firesAt(readSchedule(this.#engine.sql, this.#events.channel));

    if (dueAt === undefined || dueAt > Date.now()) {
      return;
    }

    const due = await this.#reserveSlots((sql, free) => {
      const schedule = readSchedule(sql, this.#events.channel);
      const now = Date.now();

      if (
        schedule === undefined ||
        schedule.expression === null ||
        schedule.next_at === null ||
        schedule.next_at + schedule.jitter_ms > now
      ) {
        return { reserve: [], result: undefined };
      }

      const scheduledTime = schedule.next_at;

      // Searching from nominal times keeps the offset from drifting; ticks
      // whose firing time already passed collapse into this run.
      const nextAt = nextTick(
        this.#nextOccurrence,
        schedule.expression,
        now,
        schedule.jitter_ms,
        scheduledTime
      );

      sql.exec(
        'UPDATE durability_schedule SET next_at = ? WHERE channel = ? AND id = 1',
        nextAt ?? null,
        this.#events.channel
      );
      const queued = free <= 0 || this.#hasQueued(sql);

      const row: DueRow = {
        scheduled_time: scheduledTime,
        due_at: scheduledTime + schedule.jitter_ms,
      };

      const claimed = queued
        ? this.#insertRun(sql, row, 'queued', scheduledTime)
        : this.#claimRun(sql, row, now);

      if (!claimed) {
        return { reserve: [], result: undefined };
      }

      return {
        reserve: queued ? [] : [scheduledTime],
        result: { run: this.#events.describe(row), queued },
      };
    });

    if (due === undefined) {
      return;
    }

    this.#events.emit({
      ...this.#events.entity(due.run.scheduledTime),
      type: 'due',
      queued: due.queued,
    });

    if (!due.queued) {
      this.#start(due.run);
    }
  }

  #claimRun(sql: SqlStorage, row: DueRow, now: number): boolean {
    return this.#outcomes === null
      ? !this.#active.has(row.scheduled_time)
      : this.#insertRun(sql, row, 'running', now);
  }

  #insertRun(
    sql: SqlStorage,
    row: DueRow,
    state: 'queued' | 'running',
    nextAt: number
  ): boolean {
    return (
      sql
        .exec(
          `INSERT INTO durability_schedule_runs
             (channel, scheduled_time, due_at, state, next_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT DO NOTHING
           RETURNING scheduled_time`,
          this.#events.channel,
          row.scheduled_time,
          row.due_at,
          state,
          nextAt
        )
        .toArray().length > 0
    );
  }

  #claimQueued(sql: SqlStorage, free: number): DueRow[] {
    const oldest = `channel = ? AND scheduled_time IN (
      SELECT scheduled_time FROM durability_schedule_runs
      WHERE channel = ? AND state = 'queued'
      ORDER BY scheduled_time
      LIMIT ?
    )
    RETURNING scheduled_time, due_at`;

    const { channel } = this.#events;

    const claimed =
      this.#outcomes === null
        ? sql.exec(
            `DELETE FROM durability_schedule_runs WHERE ${oldest}`,
            channel,
            channel,
            free
          )
        : sql.exec(
            `UPDATE durability_schedule_runs
             SET state = 'running', next_at = ?
             WHERE ${oldest}`,
            Date.now(),
            channel,
            channel,
            free
          );

    return v.parse(v.array(dueRowSchema), claimed.toArray());
  }

  #hasQueued(sql: SqlStorage): boolean {
    return (
      sql
        .exec(
          `SELECT 1 FROM durability_schedule_runs
           WHERE channel = ? AND state = 'queued'
           LIMIT 1`,
          this.#events.channel
        )
        .toArray().length > 0
    );
  }

  async startQueued(): Promise<void> {
    if (
      this.#active.size >= this.#maxConcurrentRuns ||
      !this.#hasQueued(this.#engine.sql)
    ) {
      return;
    }

    const started = await this.#reserveSlots((sql, free) => {
      const rows = free <= 0 ? [] : this.#claimQueued(sql, free);

      return {
        reserve: rows.map((row) => row.scheduled_time),
        result: rows,
      };
    });

    started.sort((a, b) => a.scheduled_time - b.scheduled_time);

    for (const row of started) {
      this.#start(this.#events.describe(row));
    }
  }

  /**
   * Runs `mark`, which marks runs running and returns them in `reserve`, in a
   * transaction that reserves their slots before it commits, so concurrent
   * transactions cannot overfill the slots; a rollback releases them.
   */
  async #reserveSlots<Result>(
    mark: (
      sql: SqlStorage,
      free: number
    ) => { reserve: number[]; result: Result }
  ): Promise<Result> {
    let reserved: number[] = [];

    try {
      return await this.#engine.transaction((sql) => {
        const { reserve, result } = mark(
          sql,
          this.#maxConcurrentRuns - this.#active.size
        );

        reserved = reserve;

        for (const time of reserve) {
          this.#active.set(time, 'running');
        }

        return result;
      });
    } catch (error) {
      for (const time of reserved) {
        this.#active.delete(time);
      }

      throw error;
    }
  }

  #start(run: ScheduledRun): void {
    const { scheduledTime } = run;
    const startedAt = Date.now();
    this.#events.emit({
      ...this.#events.entity(scheduledTime),
      type: 'started',
    });

    const controller = new AbortController();

    const handler = Promise.resolve().then(() =>
      this.#run({ ...run, signal: controller.signal })
    );

    const recorded = this.#engine.timer
      .withTimeout(handler, this.#runTimeoutMs, () => {
        const error = new ScheduledRunTimeoutError(this.#runTimeoutMs);
        controller.abort(error);

        return error;
      })
      .then(
        (): ScheduledRunOutcome => ({ status: 'complete' }),
        (cause: unknown): ScheduledRunOutcome => ({
          status: 'errored',
          error: serializeError(cause),
        })
      )
      .then((outcome) =>
        this.#outcomes === null
          ? this.#settle(run, outcome, startedAt)
          : this.#record(this.#outcomes, run, outcome, startedAt)
      )
      .catch((error) =>
        reportFailure(
          'durability.schedule.record_failed',
          { scheduledTime },
          error
        )
      );

    // The slot is held until the handler itself settles, even after a
    // timeout, so maxConcurrentRuns bounds the work actually in flight.
    void Promise.allSettled([handler, recorded])
      .then(() => {
        this.#active.delete(scheduledTime);
        this.#wake();

        return this.startQueued();
      })
      .catch((error) =>
        reportFailure(
          'durability.schedule.dispatch_failed',
          { scheduledTime },
          error
        )
      );
  }

  async #record(
    outcomes: OutcomeDelivery,
    run: ScheduledRun,
    outcome: ScheduledRunOutcome,
    startedAt: number
  ): Promise<void> {
    const error = outcome.status === 'errored' ? outcome.error : undefined;

    const recorded = await this.#engine.transaction(
      (sql) =>
        scheduledTimes(
          sql.exec(
            `UPDATE durability_schedule_runs
             SET state = ?, error = ?, next_at = ?, attempt = 0
             WHERE channel = ? AND scheduled_time = ? AND state = 'running'
             RETURNING scheduled_time`,
            outcome.status,
            error === undefined ? null : JSON.stringify(error),
            Date.now(),
            this.#events.channel,
            run.scheduledTime
          )
        ).length > 0
    );

    if (!recorded) {
      return;
    }

    this.#settle(run, outcome, startedAt);
    outcomes.deliver(run, outcome, 1);
  }

  #settle(
    run: ScheduledRun,
    outcome: ScheduledRunOutcome,
    startedAt: number
  ): void {
    this.#active.set(run.scheduledTime, 'settled');
    const entity = this.#events.entity(run.scheduledTime);

    const settled: Extract<DurabilityScheduleEvent, { type: 'settled' }> = {
      ...entity,
      type: 'settled',
      outcome: outcome.status,
      durationMs: Math.max(0, entity.timestamp - startedAt),
    };

    if (outcome.status === 'errored') {
      settled.error = { ...outcome.error };
    }

    this.#events.emit(settled);
  }
}
