import type { PhysicalAlarms } from './physical-alarm.js';
import type { SchedulerOptions, AlarmRetryInfo } from './options.js';
import { trace } from '../shared/dev.js';
import {
  reportFailure,
  serializeError,
  type SerializedError,
} from '../shared/errors.js';
import type { Participant, ChannelParticipant } from './participants.js';

import type { Engine } from './engine.js';

const failedRunRetryMs = 1_000;

export class AlarmRuns {
  private activeAlarms = 0;
  private failedRuns = 0;
  private earlyAlarm: { timestamp: number; cancel: () => void } | undefined;

  constructor(
    private readonly engine: Pick<
      Engine,
      'waitUntil' | 'sql' | 'objectId' | 'alarm' | 'timer' | 'scheduleNextAlarm'
    >,
    private readonly options: Readonly<SchedulerOptions>,
    private readonly participants: readonly Participant[],
    private readonly storage: Pick<DurableObjectStorage, 'getAlarm'>,
    private readonly stopping: () => boolean,
    private readonly physical: Pick<
      PhysicalAlarms,
      'writeAlarm' | 'armForHandoff'
    >
  ) {}

  get active(): boolean {
    return this.activeAlarms > 0;
  }

  resume(participant: ChannelParticipant): void {
    const { table, channel } = participant;

    const onError = (cause: unknown) =>
      reportFailure(
        'durability.channel_resume_failed',
        { table: table.name, channel },
        cause
      );

    const resumed = Promise.resolve()
      .then(async () => {
        if (this.activeAlarms > 0) {
          return undefined;
        }

        const nextAt = participant.nextPendingAt?.(this.engine.sql);

        if (nextAt === undefined) {
          return undefined;
        }

        const currentAlarm = await this.storage.getAlarm();

        if (this.activeAlarms > 0) {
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

  scheduleEarlyAlarm(timestamp: number | undefined): void {
    if (this.earlyAlarm?.timestamp === timestamp) {
      return;
    }

    if (this.earlyAlarm) {
      this.earlyAlarm.cancel();
      this.earlyAlarm = undefined;
    }

    if (timestamp === undefined || this.stopping()) {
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
      if (this.earlyAlarm?.cancel !== cancel) {
        return;
      }

      this.earlyAlarm = undefined;
      trace('scheduler.early_alarm', { scheduledTime: timestamp });

      const onError = (cause: unknown) =>
        reportFailure(
          'durability.background_execution.failed',
          { scheduledTime: timestamp },
          cause
        );

      const execution = this.engine.alarm().catch(onError);
      this.engine.waitUntil(execution, onError);
    }, delay);

    this.earlyAlarm = { timestamp, cancel };
  }

  async alarm(invocation?: AlarmInvocationInfo): Promise<void> {
    // The platform abandons an alarm after a fixed number of redeliveries of
    // the same alarm time, counting runs that die without throwing, such as
    // one that exceeds a memory or CPU limit. A new alarm time has a budget of
    // its own, so a redelivered run arms one before doing anything else.
    if (invocation?.isRetry && !(await this.armFallbackAlarm())) {
      reportFailure(
        'durability.alarm.renew_failed',
        { retryCount: invocation.retryCount },
        new Error('Could not arm a new alarm for a redelivered run')
      );
    }

    if (this.stopping()) {
      return;
    }

    try {
      await this.runAlarm(invocation);
      this.failedRuns = 0;
    } catch (error) {
      if (this.stopping()) {
        return;
      }

      // Throwing lets the platform retry, but it gives up after a few failures
      // and drops the alarm, stranding pending work. Keeping our own alarm
      // armed turns the failure into a retry we control instead.
      if (!(await this.armFallbackAlarm())) {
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

    if (!hook) {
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
  private async runAlarm(invocation?: AlarmInvocationInfo): Promise<void> {
    const startedAt = Date.now();
    const handoff = Symbol('alarm handoff');
    let cancelTimeout: (() => void) | undefined;
    let outcome: void | typeof handoff;
    this.activeAlarms += 1;

    try {
      const execution = Promise.all(
        this.participants.map((participant) =>
          participant.runDue(startedAt, invocation)
        )
      ).then(() => undefined);

      // Timer setup can throw before Promise.race observes the participant failures.
      void execution.catch(() => undefined);

      const remaining = this.options.alarmHandoffMs - (Date.now() - startedAt);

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
      this.activeAlarms -= 1;
    }

    if (this.stopping()) {
      return;
    }

    if (outcome === handoff) {
      await this.physical.armForHandoff(Date.now());

      return;
    }

    await this.engine.scheduleNextAlarm();
  }

  private async armFallbackAlarm(): Promise<boolean> {
    if (this.stopping()) {
      return false;
    }

    try {
      await this.physical.writeAlarm(Date.now() + this.options.alarmMinDelayMs);

      return true;
    } catch {
      return false;
    }
  }
}
