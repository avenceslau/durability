import type { PhysicalAlarms } from './physical-alarm.ts';
import type { SchedulerOptions, AlarmRetryInfo } from './options.ts';
import { trace } from '../shared/dev.ts';
import {
  reportFailure,
  serializeError,
  type SerializedError,
} from '../shared/errors.ts';
import type { Participant, RegisteredSource } from './participants.ts';

import type { Engine } from './engine.ts';

const failedRunRetryMs = 1_000;

export class AlarmRuns {
  private readonly runs = { platform: 0, timer: 0 };
  private unsettledPasses = 0;
  private isWorkHeldByAlarm = false;
  private failedRuns = 0;
  private earlyAlarm: { timestamp: number; cancel: () => void } | null = null;

  constructor(
    private readonly engine: Pick<
      Engine,
      'waitUntil' | 'sql' | 'objectId' | 'timer' | 'scheduleNextAlarm'
    >,
    private readonly options: Readonly<SchedulerOptions>,
    private readonly participants: readonly (Participant | RegisteredSource)[],
    private readonly storage: Pick<
      DurableObjectStorage,
      'getAlarm' | 'transaction'
    >,
    private readonly stopping: () => boolean,
    private readonly physical: Pick<
      PhysicalAlarms,
      'writeAlarm' | 'armForHandoff' | 'trackTransaction'
    >
  ) {}

  get active(): boolean {
    return this.platformActive || this.runs.timer > 0;
  }

  get platformActive(): boolean {
    return this.runs.platform > 0;
  }

  get hasHandedOverWork(): boolean {
    return (
      !this.platformActive && this.isWorkHeldByAlarm && this.hasWorkInFlight()
    );
  }

  private hasWorkInFlight(): boolean {
    return (
      this.unsettledPasses > 0 ||
      this.participants.some((participant) => participant.hasWorkInFlight?.())
    );
  }

  resume(
    nextPendingAt: (sql: SqlStorage) => number | null,
    onError: (cause: unknown) => void
  ): void {
    const resumed = Promise.resolve()
      .then(async () => {
        if (this.stopping() || this.active) {
          return undefined;
        }

        const nextAt = nextPendingAt(this.engine.sql);

        if (nextAt === null) {
          return undefined;
        }

        const currentAlarm = await this.storage.getAlarm();

        if (this.stopping() || this.active) {
          return undefined;
        }

        const now = Date.now();

        if (
          !this.options.liveTimers &&
          nextAt >= now + this.options.alarmMinDelayMs &&
          currentAlarm === nextAt
        ) {
          return undefined;
        }

        return this.engine.scheduleNextAlarm();
      })
      .catch(async (cause: unknown) => {
        if (await this.armFallbackAlarm()) {
          this.retryFailedRun();
        }

        onError(cause);
      });

    this.engine.waitUntil(resumed, onError);
  }

  scheduleEarlyAlarm(timestamp: number | null): void {
    if (this.earlyAlarm !== null && this.earlyAlarm.timestamp === timestamp) {
      return;
    }

    if (this.earlyAlarm !== null) {
      this.earlyAlarm.cancel();
      this.earlyAlarm = null;
    }

    if (timestamp === null || this.stopping()) {
      return;
    }

    const delay = timestamp - Date.now();

    // Without liveTimers the in-memory timer only covers the sub-min-delay
    // window; the physical alarm handles everything beyond it. With liveTimers
    // it fires at the exact due time no matter how far out.
    if (!this.options.liveTimers && delay >= this.options.alarmMinDelayMs) {
      return;
    }

    const cancel = this.engine.timer.schedule(() => {
      if (this.earlyAlarm === null || this.earlyAlarm.cancel !== cancel) {
        return;
      }

      this.earlyAlarm = null;
      trace('scheduler.early_alarm', { scheduledTime: timestamp });

      const onError = (cause: unknown) =>
        reportFailure(
          'durability.background_execution.failed',
          { scheduledTime: timestamp },
          cause
        );

      const execution = this.alarm(undefined, 'timer').catch(onError);
      this.engine.waitUntil(execution, onError);
    }, delay);

    this.earlyAlarm = { timestamp, cancel };
  }

  async alarm(
    invocation?: AlarmInvocationInfo,
    source: 'platform' | 'timer' = 'platform'
  ): Promise<void> {
    // The platform abandons an alarm after a fixed number of redeliveries of
    // the same alarm time, counting runs that die without throwing, such as
    // one that exceeds a memory or CPU limit. A new alarm time has a budget of
    // its own, so a redelivered run arms one before doing anything else.
    if (
      invocation?.isRetry &&
      !(await this.armFallbackAlarm()) &&
      !this.stopping()
    ) {
      reportFailure(
        'durability.alarm.renew_failed',
        { retryCount: invocation.retryCount },
        new Error('Could not arm a new alarm for a redelivered run')
      );
    }

    if (this.stopping()) {
      return;
    }

    await this.runAlarm(invocation, source);
  }

  private async handleAlarmFailure(
    error: unknown,
    invocation: AlarmInvocationInfo | undefined
  ): Promise<void> {
    const armed = await this.armFallbackAlarm();

    if (this.stopping()) {
      return;
    }

    // The platform gives up after a few retries. Only rely on it when
    // the scheduler cannot set a new alarm of its own.
    if (!armed) {
      throw error;
    }

    reportFailure(
      'durability.alarm.failed',
      { retryInMs: this.options.alarmMinDelayMs },
      error
    );
    this.notifyAlarmRetry(serializeError(error), invocation);
    this.retryFailedRun();
  }

  /**
   * A transient storage fault would otherwise leave all due work to the
   * fallback alarm, up to `alarmMinDelayMs` away: longer than a holder's
   * grant window, for one. The in-memory timer retries sooner, backing off to
   * that fallback while runs keep failing.
   */
  private retryFailedRun(): void {
    this.failedRuns += 1;

    const delay = Math.min(
      failedRunRetryMs * 2 ** (this.failedRuns - 1),
      this.options.alarmMinDelayMs
    );

    this.scheduleEarlyAlarm(Date.now() + delay);
  }

  private notifyAlarmRetry(
    error: SerializedError,
    invocation: AlarmInvocationInfo | undefined
  ): void {
    const hook = this.options.onAlarmRetry;

    if (hook === null) {
      return;
    }

    const objectId = this.engine.objectId();

    const retryInfo: AlarmRetryInfo = {
      error,
      retryInMs: this.options.alarmMinDelayMs,
    };

    if (invocation !== undefined) {
      retryInfo.retryCount = invocation.retryCount;
      retryInfo.isRetry = invocation.isRetry;
    }

    if (objectId !== undefined) {
      retryInfo.objectId = objectId;
    }

    const report = (cause: unknown): void =>
      reportFailure(
        'durability.alarm.retry_hook_failed',
        { retryInMs: retryInfo.retryInMs },
        cause
      );

    try {
      const hookCompletion = hook(retryInfo);

      if (hookCompletion !== undefined) {
        this.engine.waitUntil(
          Promise.resolve(hookCompletion).catch(report),
          report
        );
      }
    } catch (hookError) {
      report(hookError);
    }
  }

  /**
   * Runs every participant's due work, hands off to a fresh alarm if the
   * invocation approaches its wall-time limit, and re-arms the physical alarm.
   */
  private async runAlarm(
    invocation: AlarmInvocationInfo | undefined,
    source: 'platform' | 'timer'
  ): Promise<void> {
    const startedAt = Date.now();
    const handoff = Symbol('alarm handoff');
    let outcome: void | typeof handoff;
    this.isWorkHeldByAlarm =
      source === 'platform' ||
      (this.isWorkHeldByAlarm && this.hasWorkInFlight());
    this.runs[source] += 1;

    try {
      const execution = this.trackPass(
        this.participants.map((participant) =>
          participant.runDue(startedAt, invocation)
        )
      );

      // Timer setup can throw before Promise.race observes the participant failures.
      void execution.catch(() => undefined);

      const remaining = this.options.alarmHandoffMs - (Date.now() - startedAt);

      let cancelTimeout: (() => void) | undefined;

      try {
        outcome = await Promise.race([
          execution,
          new Promise<typeof handoff>((resolve) => {
            cancelTimeout = this.engine.timer.schedule(
              () => resolve(handoff),
              remaining
            );
          }),
        ]);
      } finally {
        cancelTimeout?.();
      }
    } catch (error) {
      // Keep redelivery protected until the retry transaction settles.
      await this.handleAlarmFailure(error, invocation);

      return;
    } finally {
      this.runs[source] -= 1;
    }

    if (this.stopping()) {
      return;
    }

    try {
      if (outcome === handoff) {
        this.isWorkHeldByAlarm = true;
        await this.physical.armForHandoff(Date.now());
      } else {
        await this.engine.scheduleNextAlarm();
      }

      this.failedRuns = 0;
    } catch (error) {
      await this.handleAlarmFailure(error, invocation);
    }
  }

  private async trackPass(work: Promise<void>[]): Promise<void> {
    const settle = () => {
      this.unsettledPasses -= 1;
    };

    this.unsettledPasses += 1;

    try {
      await Promise.all(work);
      settle();
    } catch (error) {
      void Promise.allSettled(work).then(settle);
      throw error;
    }
  }

  private async armFallbackAlarm(): Promise<boolean> {
    if (this.stopping()) {
      return false;
    }

    try {
      // Another participant may still be rolling back its transaction.
      const committed = this.storage.transaction(async (physicalAlarm) => {
        if (this.stopping()) {
          return false;
        }

        await this.physical.writeAlarm(
          Date.now() + this.options.alarmMinDelayMs,
          physicalAlarm
        );

        return true;
      });

      return await this.physical.trackTransaction(committed);
    } catch {
      return false;
    }
  }
}
