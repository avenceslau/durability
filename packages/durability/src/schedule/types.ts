import type { SerializedError } from '../shared/errors.ts';
import type { DurabilityRetryOptions } from '../shared/policy.ts';
import type { SchedulerAttachment } from '../scheduler/index.ts';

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

export type ScheduledRunEntity = {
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
  onOutcome?(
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
