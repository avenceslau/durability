import * as v from 'valibot';
import { reportFailure, serializeError } from '../shared/errors.ts';
import { ScheduledOutcomeTimeoutError } from './errors.ts';
import { isHeld } from './holds.ts';
import type { Engine } from '../scheduler/index.ts';
import type {
  ScheduledRun,
  ScheduledRunOutcome,
  DurabilityScheduleConfig,
} from './types.ts';
import { runRowSchema, outcomeOf } from './store.ts';
import { maxDelayMs, type ScheduleOptions } from './options.ts';
import type { RunEvents } from './events.ts';

const fallbackRetryMs = 60_000;

export class OutcomeDelivery {
  readonly #engine: Engine;
  readonly #events: RunEvents;
  readonly #wake: () => void;

  readonly #onOutcome: DurabilityScheduleConfig['onOutcome'];
  readonly #outcomeTimeoutMs: number;
  readonly #maxOutcomeAttempts: number;
  readonly #delay: (attempt: number) => number;

  readonly #delivering = new Map<number, number>();

  constructor(
    engine: Engine,
    events: RunEvents,
    wake: () => void,
    options: ScheduleOptions
  ) {
    this.#engine = engine;
    this.#events = events;
    this.#wake = wake;
    this.#onOutcome = options.onOutcome;
    this.#outcomeTimeoutMs = options.outcomeTimeoutMs;
    this.#maxOutcomeAttempts = options.maxOutcomeAttempts;
    this.#delay = options.delay;
  }

  get delivering(): ReadonlyMap<number, number> {
    return this.#delivering;
  }

  deliverDue(active: ReadonlyMap<number, 'running' | 'settled'>): void {
    const due = v.parse(
      v.array(runRowSchema),
      this.#engine.sql
        .exec(
          `SELECT * FROM durability_schedule_runs
           WHERE channel = ? AND state IN ('complete', 'errored') AND next_at <= ?`,
          this.#events.channel,
          Date.now()
        )
        .toArray()
    );

    for (const row of due) {
      if (isHeld(row, active, this.#delivering)) {
        continue;
      }

      this.deliver(this.#events.describe(row), outcomeOf(row), row.attempt + 1);
    }
  }

  deliver(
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
        this.#events.channel,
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
          this.#events.channel,
          run.scheduledTime
        );
      });
      reportFailure(
        'durability.schedule.outcome_dead_lettered',
        { scheduledTime: run.scheduledTime, attempt },
        cause
      );
      this.#events.emit({
        ...this.#events.entity(run.scheduledTime),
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
        this.#events.channel,
        run.scheduledTime
      );
    });
    this.#events.emit({
      ...this.#events.entity(run.scheduledTime),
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
