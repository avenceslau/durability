import * as v from 'valibot';
import { traceLifecycle, traceMethods } from '../dev.js';
import {
  reportFailure,
  ScheduledOutcomeTimeoutError,
  ScheduledRunInterruptedError,
  ScheduledRunTimeoutError,
  serializeError,
  type SerializedError,
} from '../errors.js';
import { nextTick } from './cursor.js';
import { isHeld } from './holds.js';
import { durabilityScheduleMigrations } from './migrations.js';
import {
  migrateCapability,
  type DurabilityMigrationResult,
} from '../migrations.js';
import {
  assertPositiveInteger,
  type DurabilityRetryOptions,
} from '../policy.js';
import {
  isFunction,
  isNonEmptyString,
  isNumber,
  isObject,
} from '../predicates.js';
import {
  assertChannel,
  defaultChannel,
  engineFor,
  type Engine,
  type SchedulerAttachment,
} from '../scheduler/index.js';
import type { DurableTable } from '../storage.js';
import { exponential, jitter } from '../utils.js';

const runsTable: DurableTable = {
  name: 'durability_schedule_runs',
  key: 'scheduled_time',
};

// setTimeout overflows past 2^31 - 1 ms.
const maxDelayMs = 2 ** 31 - 1;
const fallbackRetryMs = 60_000;

const scheduleRowSchema = v.object({
  version: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  expression: v.nullable(v.string()),
  next_at: v.nullable(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
  start_after: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  jitter_ms: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

const runStateSchema = v.picklist(['queued', 'running', 'complete', 'errored']);

const runRowSchema = v.object({
  scheduled_time: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  due_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  state: runStateSchema,
  next_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  attempt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  error: v.nullable(v.string()),
});

type RunRow = v.InferOutput<typeof runRowSchema>;

const timeRowSchema = v.object({
  scheduled_time: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

const dueRowSchema = v.object({
  scheduled_time: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  due_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

const timedRowSchema = v.object({
  attempt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  scheduled_time: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  next_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

const serializedErrorSchema = v.object({
  name: v.string(),
  message: v.string(),
});

/** A schedule as passed to {@link DurabilitySchedule.set}. */
export type ScheduleDefinition = {
  /** Opaque to durability: only `nextOccurrence` interprets it. */
  expression: string;
  /**
   * Orders updates: `set` stores only a version higher than the stored one,
   * and the same version only re-arms a lost alarm.
   */
  version: number;
  /**
   * Delays every tick by one fixed offset after its nominal time, to spread
   * objects that share an expression. A number is the offset; `{ maxMs }`
   * picks one uniformly in `[0, maxMs]` when the version is stored, so
   * resending that version keeps it. Defaults to 0, at most 2^31 - 1. Keep
   * it below the expression's interval.
   */
  jitterMs?: number | { maxMs: number };
};

/** The stored schedule returned by {@link DurabilitySchedule.get}. */
export type ScheduleState = {
  expression: string;
  version: number;
  /** The stored offset, including one picked from `{ maxMs }`. */
  jitterMs: number;
  /**
   * The next tick's nominal time, or `undefined` once `nextOccurrence`
   * returned none. It fires at `nextAt + jitterMs`.
   */
  nextAt: number | undefined;
};

/** One tick's run. */
export type ScheduledRun = {
  /** The tick's nominal time, as `nextOccurrence` returned it. */
  scheduledTime: number;
  /**
   * When the tick fired: `scheduledTime` plus the schedule's `jitterMs`. A run
   * that waited for a slot starts later.
   */
  dueAt: number;
  /**
   * `<objectId>:<scheduledTime>`, or the bare scheduled time when the context
   * has no object ID. A named channel appends `:` and its JSON-encoded name.
   * A tick fires at most once per channel, so the key is unique per run.
   */
  idempotencyKey: string;
};

/** What `run` receives. */
export type ScheduledRunContext = ScheduledRun & {
  /** Aborted when the run exceeds `runTimeoutMs`. */
  signal: AbortSignal;
};

/** What a run ended with, as passed to `onOutcome`. */
export type ScheduledRunOutcome =
  | { status: 'complete' }
  | { status: 'errored'; error: SerializedError };

/** The run an `onOutcome` call reports. */
export type ScheduledOutcomeDelivery = ScheduledRun & {
  /** One-based delivery attempt of this outcome. */
  attempt: number;
};

type ScheduledRunEntity = {
  entityKind: 'scheduled_run';
  /** The run's idempotency key. */
  id: string;
  scheduledTime: number;
  timestamp: number;
};

/** Best-effort lifecycle signal for one scheduled run. */
export type DurabilityScheduleEvent = ScheduledRunEntity &
  (
    | {
        /** A tick recorded the run; `queued` when no run slot was free. */
        type: 'due';
        queued: boolean;
      }
    | { type: 'started' }
    | {
        /**
         * The outcome was recorded. An interrupted run has no `durationMs` and
         * a `ScheduledRunInterruptedError`.
         */
        type: 'settled';
        outcome: ScheduledRunOutcome['status'];
        error?: SerializedError;
        durationMs?: number;
      }
    | {
        type: 'outcome_retry';
        attempt: number;
        error: SerializedError;
        nextAttemptAt: number;
      }
    | {
        /** `onOutcome` failed `maxAttempts` times; the run's row is deleted. */
        type: 'dead_lettered';
        attempt: number;
        error: SerializedError;
      }
  );

export type DurabilityScheduleConfig = SchedulerAttachment & {
  /**
   * Stable channel ID. Instances on one scheduler share storage, partitioned
   * by channel; each has its own schedule, runs and hooks. A library should
   * use its own channel so its schedule never meets the application's.
   * Defaults to `default`.
   */
  channel?: string;
  /**
   * Returns the first tick strictly after `after`, or `undefined` for none.
   * Both the tick and its jittered firing time must be safe integers.
   * Must be synchronous; durability ships no cron parser. When its answers
   * change, call {@link DurabilitySchedule.reschedule}.
   */
  nextOccurrence(expression: string, after: number): number | undefined;
  /** The work of one tick. Throwing or timing out makes the run `errored`. */
  run(run: ScheduledRunContext): void | Promise<void>;
  /**
   * Receives each run's outcome at least once. Returning acknowledges it and
   * deletes the run's row; throwing retries it with `outcomeRetries`.
   */
  onOutcome(
    run: ScheduledOutcomeDelivery,
    outcome: ScheduledRunOutcome
  ): void | Promise<void>;
  /** Runs in flight at once; later runs wait durably in order. Defaults to 10. */
  maxConcurrentRuns?: number;
  /** Maximum duration of one run. Defaults to 15 minutes. */
  runTimeoutMs?: number;
  /** Maximum duration of one `onOutcome` call. Defaults to 60 seconds. */
  outcomeTimeoutMs?: number;
  /** `onOutcome` retries. `maxAttempts` defaults to 10, counting the first. */
  outcomeRetries?: DurabilityRetryOptions;
  onLifecycleEvent?: (event: DurabilityScheduleEvent) => void | Promise<void>;
};

type StoredSchedule = v.InferOutput<typeof scheduleRowSchema>;

const readSchedule = (
  sql: SqlStorage,
  channel: string
): StoredSchedule | undefined =>
  v.parse(
    v.optional(scheduleRowSchema),
    sql
      .exec(
        `SELECT
             version,
             expression,
             next_at,
             start_after,
             jitter_ms
           FROM durability_schedule
           WHERE channel = ? AND id = 1`,
        channel
      )
      .toArray()[0]
  );

const writeSchedule = (
  sql: SqlStorage,
  channel: string,
  schedule: StoredSchedule
): void => {
  sql.exec(
    `INSERT INTO durability_schedule (
       channel,
       id,
       version,
       expression,
       next_at,
       start_after,
       jitter_ms
     )
     VALUES (?, 1, ?, ?, ?, ?, ?)
     ON CONFLICT (channel, id) DO UPDATE SET
       version = excluded.version,
       expression = excluded.expression,
       next_at = excluded.next_at,
       start_after = excluded.start_after,
       jitter_ms = excluded.jitter_ms`,
    channel,
    schedule.version,
    schedule.expression,
    schedule.next_at,
    schedule.start_after,
    schedule.jitter_ms
  );
};

const firesAt = (schedule: StoredSchedule | undefined): number | undefined =>
  schedule === undefined || schedule.next_at === null
    ? undefined
    : schedule.next_at + schedule.jitter_ms;

const scheduledTimes = (cursor: { toArray(): unknown[] }): number[] =>
  v
    .parse(v.array(timeRowSchema), cursor.toArray())
    .map((row) => row.scheduled_time);

const outcomeOf = (row: RunRow): ScheduledRunOutcome =>
  row.state === 'errored'
    ? {
        status: 'errored',
        error: v.parse(serializedErrorSchema, JSON.parse(row.error ?? '{}')),
      }
    : { status: 'complete' };

const assertNonNegative = (name: string, value: number): void => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
};

const assertJitter = (name: string, value: number): void => {
  assertNonNegative(name, value);

  if (value > maxDelayMs) {
    throw new RangeError(`${name} must be at most ${maxDelayMs}`);
  }
};

const pickJitter = (jitterMs: ScheduleDefinition['jitterMs'] = 0): number => {
  if (isNumber(jitterMs)) {
    assertJitter('Schedule jitterMs', jitterMs);

    return jitterMs;
  }

  if (!isObject(jitterMs)) {
    throw new TypeError('Schedule jitterMs must be a number or { maxMs }');
  }

  assertJitter('Schedule jitterMs.maxMs', jitterMs.maxMs);

  return Math.floor(Math.random() * (jitterMs.maxMs + 1));
};

const assertDelay = (name: string, value: number): void => {
  assertPositiveInteger(name, value);

  if (value > maxDelayMs) {
    throw new RangeError(`${name} must be at most ${maxDelayMs}`);
  }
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
  readonly #run: DurabilityScheduleConfig['run'];
  readonly #onOutcome: DurabilityScheduleConfig['onOutcome'];
  readonly #maxConcurrentRuns: number;
  readonly #runTimeoutMs: number;
  readonly #outcomeTimeoutMs: number;
  readonly #maxOutcomeAttempts: number;
  readonly #delay: (attempt: number) => number;
  readonly #keyPrefix: string;
  readonly #keySuffix: string;
  readonly #emit: (event: DurabilityScheduleEvent) => void;
  /** A settled run holds its slot until the handler also returns. */
  readonly #active = new Map<number, 'running' | 'settled'>();
  readonly #delivering = new Map<number, number>();
  /** The loop that keeps an alarm invocation open while work is in flight. */
  #loop: Promise<void> | undefined;
  #woken = false;
  #wakeSleeper: (() => void) | undefined;

  constructor(config: DurabilityScheduleConfig) {
    this.#channel = assertChannel(
      'DurabilitySchedule',
      config.channel ?? defaultChannel
    );

    for (const name of ['nextOccurrence', 'run', 'onOutcome'] as const) {
      if (!isFunction(config[name])) {
        throw new TypeError(`Schedule requires a ${name} function`);
      }
    }

    this.#nextOccurrence = config.nextOccurrence;
    this.#run = config.run;
    this.#onOutcome = config.onOutcome;
    this.#maxConcurrentRuns = config.maxConcurrentRuns ?? 10;
    assertPositiveInteger('maxConcurrentRuns', this.#maxConcurrentRuns);
    this.#runTimeoutMs = config.runTimeoutMs ?? 15 * 60_000;
    assertDelay('runTimeoutMs', this.#runTimeoutMs);
    this.#outcomeTimeoutMs = config.outcomeTimeoutMs ?? 60_000;
    assertDelay('outcomeTimeoutMs', this.#outcomeTimeoutMs);
    this.#maxOutcomeAttempts = config.outcomeRetries?.maxAttempts ?? 10;
    assertPositiveInteger(
      'outcomeRetries.maxAttempts',
      this.#maxOutcomeAttempts
    );
    this.#delay =
      config.outcomeRetries?.delay ??
      ((attempt) => jitter(exponential(attempt)));

    this.#engine = engineFor(config);
    const objectId = this.#engine.objectId();
    this.#keyPrefix = objectId === undefined ? '' : `${objectId}:`;
    // Default keys end in a digit and named keys in a quote, so the two never
    // meet, and the default channel keeps the keys it had before channels.
    this.#keySuffix =
      this.#channel === defaultChannel
        ? ''
        : `:${JSON.stringify(this.#channel)}`;
    this.#emit = traceLifecycle(
      this.#engine.emitter<DurabilityScheduleEvent>(config.onLifecycleEvent)
    );
    this.#engine.migrateSchema('schedule', durabilityScheduleMigrations);
    this.#engine.registerChannel({
      table: runsTable,
      channelTables: ['durability_schedule'],
      channel: this.#channel,
      helper: 'DurabilitySchedule',
      runDue: () => this.#hold(),
      nextPendingAt: (sql) => this.#nextPendingAt(sql),
      holding: () => this.#loop !== undefined,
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
  #nextPendingAt(sql: SqlStorage): number | undefined {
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

    for (const row of rows) {
      if (isHeld(row, this.#active, this.#delivering)) {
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

    return held.length === 0 ? undefined : Math.min(...held);
  }

  #idempotencyKey(scheduledTime: number): string {
    return `${this.#keyPrefix}${scheduledTime}${this.#keySuffix}`;
  }

  #describe(row: v.InferOutput<typeof dueRowSchema>): ScheduledRun {
    return {
      scheduledTime: row.scheduled_time,
      dueAt: row.due_at,
      idempotencyKey: this.#idempotencyKey(row.scheduled_time),
    };
  }

  #entity(scheduledTime: number): ScheduledRunEntity {
    return {
      entityKind: 'scheduled_run',
      id: this.#idempotencyKey(scheduledTime),
      scheduledTime,
      timestamp: Date.now(),
    };
  }

  /**
   * The scheduler's alarm pass for this capability. While runs or deliveries
   * are in flight it stays pending, so the alarm invocation that called it
   * keeps the object in memory; the scheduler hands off to a fresh alarm before
   * the wall-time limit, and that alarm joins the same loop.
   */
  #hold(): Promise<void> {
    this.#wake();

    if (this.#loop) {
      return this.#loop;
    }

    const loop = this.#drive().finally(() => {
      if (this.#loop === loop) {
        this.#loop = undefined;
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

      if (this.#active.size === 0 && this.#delivering.size === 0) {
        return;
      }

      // eslint-disable-next-line no-await-in-loop
      await this.#sleep(this.#nextWakeAt());
    }
  }

  async #pass(): Promise<void> {
    await this.#interruptOrphans();
    this.#deliverDue();

    try {
      await this.#tick();
    } finally {
      await this.#startQueued();
    }
  }

  #wake(): void {
    this.#woken = true;
    this.#wakeSleeper?.();
  }

  async #sleep(until: number | undefined): Promise<void> {
    if (this.#woken) {
      return;
    }

    let cancelTimeout: (() => void) | undefined;

    try {
      await new Promise<void>((resolve) => {
        this.#wakeSleeper = resolve;

        if (until !== undefined) {
          cancelTimeout = this.#engine.timer.schedule(
            resolve,
            until - Date.now()
          );
        }
      });
    } finally {
      cancelTimeout?.();
      this.#wakeSleeper = undefined;
    }
  }

  /** The next time the loop has timed work: a tick or an outcome retry. */
  #nextWakeAt(): number | undefined {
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
      .filter((row) => !isHeld(row, this.#active, this.#delivering))
      .map((row) => row.next_at);

    const tick = firesAt(readSchedule(sql, this.#channel));

    if (tick !== undefined) {
      times.push(tick);
    }

    return times.length === 0 ? undefined : Math.min(...times);
  }

  /**
   * A row marked running that no slot in this instance holds outlived the
   * instance that started it, so it is reported as errored instead of re-run.
   */
  async #interruptOrphans(): Promise<void> {
    const orphans = (sql: SqlStorage): number[] =>
      scheduledTimes(
        sql.exec(
          `SELECT scheduled_time FROM durability_schedule_runs
           WHERE channel = ? AND state = 'running'`,
          this.#channel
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
          this.#channel,
          time
        );
      }

      return times;
    });

    for (const time of interrupted) {
      this.#emit({
        ...this.#entity(time),
        type: 'settled',
        outcome: 'errored',
        error,
      });
    }
  }

  async #tick(): Promise<void> {
    const dueAt = firesAt(readSchedule(this.#engine.sql, this.#channel));

    if (dueAt === undefined || dueAt > Date.now()) {
      return;
    }

    const due = await this.#reserveSlots((sql, free) => {
      const schedule = readSchedule(sql, this.#channel);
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
        this.#channel
      );
      const queued = free <= 0 || this.#hasQueued(sql);

      const [row] = v.parse(
        v.array(dueRowSchema),
        sql
          .exec(
            `INSERT INTO durability_schedule_runs
               (channel, scheduled_time, due_at, state, next_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT DO NOTHING
             RETURNING scheduled_time, due_at`,
            this.#channel,
            scheduledTime,
            scheduledTime + schedule.jitter_ms,
            queued ? 'queued' : 'running',
            queued ? scheduledTime : now
          )
          .toArray()
      );

      if (row === undefined) {
        return { reserve: [], result: undefined };
      }

      return {
        reserve: queued ? [] : [scheduledTime],
        result: { run: this.#describe(row), queued },
      };
    });

    if (due === undefined) {
      return;
    }

    this.#emit({
      ...this.#entity(due.run.scheduledTime),
      type: 'due',
      queued: due.queued,
    });

    if (!due.queued) {
      this.#start(due.run);
    }
  }

  #hasQueued(sql: SqlStorage): boolean {
    return (
      sql
        .exec(
          `SELECT 1 FROM durability_schedule_runs
           WHERE channel = ? AND state = 'queued'
           LIMIT 1`,
          this.#channel
        )
        .toArray().length > 0
    );
  }

  async #startQueued(): Promise<void> {
    if (
      this.#active.size >= this.#maxConcurrentRuns ||
      !this.#hasQueued(this.#engine.sql)
    ) {
      return;
    }

    const started = await this.#reserveSlots((sql, free) => {
      const rows =
        free <= 0
          ? []
          : v.parse(
              v.array(dueRowSchema),
              sql
                .exec(
                  `UPDATE durability_schedule_runs
                   SET state = 'running', next_at = ?
                   WHERE channel = ? AND scheduled_time IN (
                     SELECT scheduled_time FROM durability_schedule_runs
                     WHERE channel = ? AND state = 'queued'
                     ORDER BY scheduled_time
                     LIMIT ?
                   )
                   RETURNING scheduled_time, due_at`,
                  Date.now(),
                  this.#channel,
                  this.#channel,
                  free
                )
                .toArray()
            );

      return {
        reserve: rows.map((row) => row.scheduled_time),
        result: rows,
      };
    });

    started.sort((a, b) => a.scheduled_time - b.scheduled_time);

    for (const row of started) {
      this.#start(this.#describe(row));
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
    this.#emit({ ...this.#entity(scheduledTime), type: 'started' });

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
      .then((outcome) => this.#record(run, outcome, startedAt))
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

        return this.#startQueued();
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
            this.#channel,
            run.scheduledTime
          )
        ).length > 0
    );

    if (!recorded) {
      return;
    }

    this.#active.set(run.scheduledTime, 'settled');
    const entity = this.#entity(run.scheduledTime);

    const settled: Extract<DurabilityScheduleEvent, { type: 'settled' }> = {
      ...entity,
      type: 'settled',
      outcome: outcome.status,
      durationMs: Math.max(0, entity.timestamp - startedAt),
    };

    if (error !== undefined) {
      settled.error = { ...error };
    }

    this.#emit(settled);
    this.#deliver(run, outcome, 1);
  }

  #deliverDue(): void {
    const due = v.parse(
      v.array(runRowSchema),
      this.#engine.sql
        .exec(
          `SELECT * FROM durability_schedule_runs
           WHERE channel = ? AND state IN ('complete', 'errored') AND next_at <= ?`,
          this.#channel,
          Date.now()
        )
        .toArray()
    );

    for (const row of due) {
      if (isHeld(row, this.#active, this.#delivering)) {
        continue;
      }

      this.#deliver(this.#describe(row), outcomeOf(row), row.attempt + 1);
    }
  }

  #deliver(
    run: ScheduledRun,
    outcome: ScheduledRunOutcome,
    attempt: number
  ): void {
    const { scheduledTime } = run;

    if (this.#delivering.has(scheduledTime)) {
      return;
    }

    this.#delivering.set(scheduledTime, attempt);
    void this.#deliverOnce(run, outcome, attempt)
      .catch((error) =>
        reportFailure(
          'durability.schedule.delivery_failed',
          { scheduledTime },
          error
        )
      )
      .finally(() => {
        this.#delivering.delete(scheduledTime);
        this.#wake();
      });
  }

  async #deliverOnce(
    run: ScheduledRun,
    outcome: ScheduledRunOutcome,
    attempt: number
  ): Promise<void> {
    try {
      await this.#engine.timer.withTimeout(
        Promise.resolve().then(() =>
          this.#onOutcome({ ...run, attempt }, outcome)
        ),
        this.#outcomeTimeoutMs,
        () => new ScheduledOutcomeTimeoutError(this.#outcomeTimeoutMs)
      );
    } catch (failure) {
      await this.#failDelivery(run, attempt, failure);

      return;
    }

    await this.#engine.transaction((sql) => {
      sql.exec(
        `DELETE FROM durability_schedule_runs
         WHERE channel = ? AND scheduled_time = ?`,
        this.#channel,
        run.scheduledTime
      );
    });
  }

  async #failDelivery(
    run: ScheduledRun,
    attempt: number,
    cause: unknown
  ): Promise<void> {
    const error = serializeError(cause);

    if (attempt >= this.#maxOutcomeAttempts) {
      await this.#engine.transaction((sql) => {
        sql.exec(
          `DELETE FROM durability_schedule_runs
           WHERE channel = ? AND scheduled_time = ?`,
          this.#channel,
          run.scheduledTime
        );
      });
      reportFailure(
        'durability.schedule.outcome_dead_lettered',
        { scheduledTime: run.scheduledTime, attempt },
        cause
      );
      this.#emit({
        ...this.#entity(run.scheduledTime),
        type: 'dead_lettered',
        attempt,
        error,
      });

      return;
    }

    const nextAttemptAt = Date.now() + this.#retryDelay(attempt);
    await this.#engine.transaction((sql) => {
      sql.exec(
        `UPDATE durability_schedule_runs SET attempt = ?, next_at = ?
         WHERE channel = ? AND scheduled_time = ?`,
        attempt,
        nextAttemptAt,
        this.#channel,
        run.scheduledTime
      );
    });
    this.#emit({
      ...this.#entity(run.scheduledTime),
      type: 'outcome_retry',
      attempt,
      error,
      nextAttemptAt,
    });
  }

  // A broken delay policy must not strand the outcome: fall back to a fixed delay.
  #retryDelay(attempt: number): number {
    try {
      const delay = Math.round(this.#delay(attempt));

      if (Number.isSafeInteger(delay) && delay >= 0 && delay <= maxDelayMs) {
        return delay;
      }
    } catch (error) {
      reportFailure('durability.schedule.retry_policy_failed', {}, error);
    }

    return fallbackRetryMs;
  }
}

traceMethods(DurabilitySchedule.prototype, 'DurabilitySchedule');
