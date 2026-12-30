import type { SchedulerOptions } from './options.ts';
import { reportFailure } from '../shared/errors.ts';
import type { ChannelParticipants } from './participants.ts';
import type { AlarmRuns } from './alarm-run.ts';
import type { Engine } from './engine.ts';

type PhysicalAlarm = Pick<
  DurableObjectTransaction,
  'getAlarm' | 'setAlarm' | 'deleteAlarm'
>;

const alreadyDue = 0;

export class PhysicalAlarms {
  // oxlint-disable-next-line repo/no-undefined -- undefined means unknown (not yet read or invalidated); null means confirmed no alarm
  private knownAlarm: number | null | undefined;
  private alarmWrites = 0;
  private alarmReads = 0;
  private checkingAlarm = false;
  private alarmCheckRequested = false;
  private readonly openTransactions = new Set<Promise<unknown>>();

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly engine: Pick<
      Engine,
      'waitUntil' | 'sql' | 'scheduleNextAlarm'
    >,
    private readonly channels: Pick<ChannelParticipants, 'earliestPending'>,
    private readonly options: Readonly<SchedulerOptions>,
    private readonly stopping: () => boolean
  ) {}

  get readingAlarm(): boolean {
    return this.alarmReads > 0;
  }

  get pendingTransactions(): ReadonlySet<Promise<unknown>> {
    return this.openTransactions;
  }

  writeWithAlarm<T>(
    write: (sql: SqlStorage) => T,
    runs: Pick<AlarmRuns, 'active' | 'hasHandedOverWork'>
  ) {
    const alarmBefore = this.knownAlarm;
    let timer: number | null = null;
    let result: T;

    try {
      result = this.storage.transactionSync(() => {
        const written = write(this.engine.sql);
        const pending = this.channels.earliestPending();
        timer = pending.timer;
        this.armKnownAlarm(pending.physical, runs);

        return written;
      });
    } catch (error) {
      this.knownAlarm = alarmBefore;
      throw error;
    }

    return { result, timer };
  }

  async writeAlarm(
    change: number | 'delete',
    via: PhysicalAlarm = this.storage
  ): Promise<void> {
    this.alarmWrites += 1;
    this.knownAlarm = change === 'delete' ? null : change;

    try {
      if (change === 'delete') {
        await via.deleteAlarm();
      } else {
        await via.setAlarm(change);
      }
    } catch (error) {
      // oxlint-disable-next-line repo/no-undefined -- undefined marks the cached alarm unknown after a failed write; null means confirmed no alarm
      this.knownAlarm = undefined;
      throw error;
    }
  }

  private armKnownAlarm(
    pendingAt: number | null,
    runs: Pick<AlarmRuns, 'active' | 'hasHandedOverWork'>
  ): void {
    const change = this.alarmChange(this.knownAlarm, pendingAt, runs);

    // Deleting a running alarm would cancel redelivery if the handler fails.
    if (change === null || (change === 'delete' && runs.active)) {
      return;
    }

    void this.writeAlarm(change).catch((error: unknown) =>
      reportFailure('durability.alarm.arm_failed', {}, error)
    );
  }

  /**
   * A caller's transaction that rolls back after {@link Engine.commit} returned also
   * undoes the alarm write, which nothing reports. Reading the alarm once the
   * synchronous work around the commit is over finds that, and reconciles so
   * that work committed since is not left without an alarm.
   */
  checkKnownAlarm(
    runs: Pick<AlarmRuns, 'active' | 'hasHandedOverWork' | 'scheduleEarlyAlarm'>
  ): void {
    this.alarmCheckRequested = true;

    if (this.checkingAlarm) {
      return;
    }

    this.checkingAlarm = true;

    const onError = (error: unknown): void =>
      reportFailure('durability.alarm.check_failed', {}, error);

    const check = Promise.resolve()
      .then(async () => {
        this.alarmCheckRequested = false;
        const writes = this.alarmWrites;
        const alarm = await this.storage.getAlarm();

        if (
          this.stopping() ||
          this.alarmCheckRequested ||
          writes !== this.alarmWrites
        ) {
          return;
        }

        const pending = this.channels.earliestPending();

        if (!runs.active) {
          // Two caller rollbacks can leave storage and the cache agreeing on
          // null even though a commit between them left a pending row.
          this.knownAlarm = alarm;

          if (this.alarmChange(alarm, pending.physical, runs) !== null) {
            await this.engine.scheduleNextAlarm();

            return;
          }
        }

        runs.scheduleEarlyAlarm(pending.timer);
      })
      .catch(onError)
      .finally(() => {
        this.checkingAlarm = false;

        if (this.alarmCheckRequested && !this.stopping()) {
          this.checkKnownAlarm(runs);
        }
      });

    this.engine.waitUntil(check, onError);
  }

  trackTransaction<T>(committed: Promise<T>): Promise<T> {
    this.openTransactions.add(committed);
    const settled = () => this.openTransactions.delete(committed);

    void committed.then(settled, () => {
      // A rollback may have undone the physical alarm write.
      // oxlint-disable-next-line repo/no-undefined -- undefined marks the cached alarm unknown after a rollback; null means confirmed no alarm
      this.knownAlarm = undefined;
      settled();
    });

    return committed;
  }

  private alarmChange(
    current: number | null | undefined,
    pendingAt: number | null,
    runs: Pick<AlarmRuns, 'hasHandedOverWork'>
  ): number | 'delete' | null {
    const now = Date.now();
    const next = runs.hasHandedOverWork ? alreadyDue : pendingAt;

    if (next === null) {
      return current === null ? null : 'delete';
    }

    const target = Math.max(next, now + this.options.alarmMinDelayMs);

    // Preserve a fallback inside this range so frequent reconciliation cannot push it later.
    if (
      current !== undefined &&
      current !== null &&
      current >= next &&
      current <= target
    ) {
      return null;
    }

    return target;
  }

  async reconcilePhysicalAlarm(
    physicalAlarm: PhysicalAlarm,
    runs: Pick<AlarmRuns, 'platformActive' | 'hasHandedOverWork'>
  ): Promise<void> {
    // Synchronous commits during this read are savepoints. Only the rows
    // that survive them determine the enclosing transaction's alarm.
    let current: number | null;
    this.alarmReads += 1;

    try {
      current = await physicalAlarm.getAlarm();
    } finally {
      this.alarmReads -= 1;
    }

    this.knownAlarm = current;
    const pendingAt = this.channels.earliestPending().physical;
    const change = this.alarmChange(current, pendingAt, runs);

    // A timer pass can delete the last alarm, but a platform delivery
    // still needs redelivery protection.
    if (change === 'delete' && runs.platformActive) {
      return;
    }

    if (change !== null) {
      await this.writeAlarm(change, physicalAlarm);
    }
  }

  armForHandoff(timestamp: number): Promise<void> {
    const committed = this.storage.transaction(async (physicalAlarm) => {
      const currentAlarm = await physicalAlarm.getAlarm();

      const target = Math.max(
        timestamp,
        Date.now() + this.options.alarmMinDelayMs
      );

      this.knownAlarm = currentAlarm;

      if (currentAlarm === null || currentAlarm > target) {
        await this.writeAlarm(target, physicalAlarm);
      }
    });

    return this.trackTransaction(committed);
  }
}
