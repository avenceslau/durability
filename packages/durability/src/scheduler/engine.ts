// The scheduler owns the object's physical alarm, so its own alarm() is the
// one place allowed to set it.
/* oxlint-disable durability/no-alarm-changes-in-alarm-handler */
import {
  SchedulerOptions,
  type AlarmRetryInfo,
  type DurabilityContext,
  type DurabilitySchedulerOptions,
} from './options.js';
import * as v from 'valibot';
import { trace, traceStorage } from '../shared/dev.js';
import {
  DurabilityDestroyedError,
  isErrorInstance,
  reportFailure,
  serializeError,
  type SerializedError,
} from '../shared/errors.js';
import {
  createEmitter,
  type DurabilityLifecycleEvent,
} from '../shared/lifecycle.js';
import {
  isSchemaCurrent,
  migrateCapability,
  type MigrationCapability,
} from '../shared/migrations.js';
import { assertPositiveInteger } from '../shared/policy.js';
import { deleteStaleMemos } from '../memoize/index.js';
import { SharedTimer } from '../shared/timer.js';
import {
  channelBindings,
  channelClause,
  tableOwner,
  type DurableTable,
} from '../shared/storage.js';
import type { DurableMigrations } from '@durability/storage';
import {
  type Participant,
  type ChannelParticipant,
  activeKey,
  ChannelParticipants,
} from './participants.js';
import {
  type ActiveExecution,
  type ExecutionRow,
  type ExecutionSpec,
  Attempts,
} from './attempts.js';

const defaultDestroyWaitMs = 30_000;
const failedRunRetryMs = 1_000;

const countRowSchema = v.object({
  count: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

type PhysicalAlarm = Pick<
  DurableObjectTransaction,
  'getAlarm' | 'setAlarm' | 'deleteAlarm'
>;

/**
 * Called after a record may have settled. Successful completions pass the
 * executed row because some tables delete it on success; other changes pass
 * nothing and listeners re-read storage.
 */
export type SettlementListener = (completed?: ExecutionRow) => void;

export class Engine {
  /** Holds the timeouts of every helper on the object behind one native timer. */
  readonly timer = new SharedTimer();
  private context: DurabilityContext;
  private readonly storage: DurableObjectStorage;
  private readonly options = new SchedulerOptions();
  private readonly participants: Participant[] = [];
  private readonly claimedChannels = new Map<string, Set<string>>();
  private readonly migrated = new Set<MigrationCapability>();
  private availablePermits = this.options.alarmConcurrency;
  private readonly permitWaiters: Array<(release: () => void) => void> = [];
  private alarmRefresh: Promise<void> | undefined;
  private alarmRefreshRequested = false;
  private activeAlarms = 0;
  private failedRuns = 0;
  private knownAlarm: number | null | undefined;
  private alarmWrites = 0;
  private checkingAlarm = false;
  private alarmCheckRequested = false;
  private commitDepth = 0;
  private readonly attempts = new Attempts(
    this,
    () => this.destroying !== undefined
  );
  private readonly executions = new Set<ActiveExecution>();
  private readonly openTransactions = new Set<Promise<unknown>>();
  private destroying: Promise<void> | undefined;
  private destroyed = false;
  private earlyAlarm: { timestamp: number; cancel: () => void } | undefined;
  private readonly watchers = new Map<
    string,
    Map<string, Set<SettlementListener>>
  >();
  private readonly channels = new ChannelParticipants(this, this.participants);

  constructor(context: DurabilityContext, options: DurabilitySchedulerOptions) {
    this.context = context;
    this.storage = traceStorage(context.storage);
    this.configure(options);
  }

  get sql(): SqlStorage {
    this.assertNotDestroyed();

    return this.storage.sql;
  }

  /**
   * Joins one more helper or scheduler handle to this object's scheduler. The
   * first context that can `waitUntil` is kept, so a bare `{ storage }` context
   * attached first does not hide it from the rest.
   */
  attach(
    context: DurabilityContext,
    options: DurabilitySchedulerOptions
  ): void {
    if (
      this.context.waitUntil === undefined &&
      context.waitUntil !== undefined
    ) {
      this.context = context;
    }

    this.configure(options);
  }

  get liveTimers(): boolean {
    return this.options.liveTimers;
  }

  private configure(options: DurabilitySchedulerOptions): void {
    const previous = this.options.alarmConcurrency;
    this.options.merge(options);

    // Permits already handed out stay out; raising the limit frees more now.
    this.availablePermits += this.options.alarmConcurrency - previous;

    while (this.availablePermits > 0 && this.permitWaiters.length > 0) {
      const waiter = this.permitWaiters.shift()!;
      this.availablePermits -= 1;
      waiter(this.createRelease());
    }
  }

  register(participant: Participant): void {
    const { name } = participant.table;

    if (this.participants.some(({ table }) => table.name === name)) {
      throw new Error(`A ${name} helper is already attached to this scheduler`);
    }

    this.participants.push(participant);
  }

  /** Reserves an instance identity, including for helpers that do not schedule work. */
  claimChannel(kind: string, channel: string, helper: string): void {
    const claimed = this.claimedChannels.get(kind) ?? new Set<string>();

    if (claimed.has(channel)) {
      throw new Error(
        `${helper} for channel "${channel}" is already attached to this scheduler`
      );
    }

    claimed.add(channel);
    this.claimedChannels.set(kind, claimed);
  }

  registerChannel(participant: ChannelParticipant): void {
    this.channels.registerChannel(participant);
    const { table, channel } = participant;

    if (participant.nextPendingAt !== undefined) {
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

          const nextAt = participant.nextPendingAt?.(this.sql);

          if (nextAt === undefined) {
            return undefined;
          }

          const currentAlarm = await this.storage.getAlarm();

          if (this.activeAlarms > 0) {
            return undefined;
          }

          const now = Date.now();

          if (
            !this.liveTimers &&
            nextAt >= now + this.options.alarmMinDelayMs &&
            currentAlarm === nextAt
          ) {
            return undefined;
          }

          return this.scheduleNextAlarm();
        })
        .catch(async (cause: unknown) => {
          if (await this.armFallbackAlarm()) {
            this.retryFailedRun();
          }

          onError(cause);
        });

      this.waitUntil(resumed, onError);
    }
  }

  waitUntil(
    promise: Promise<unknown>,
    onError: (cause: unknown) => void
  ): void {
    if (!this.context.waitUntil) {
      return;
    }

    try {
      this.context.waitUntil(promise);
    } catch (error) {
      onError(error);
    }
  }

  /**
   * The owning Durable Object's ID. The public context type omits it, but the
   * `DurableObjectState` applications pass at runtime carries it.
   */
  objectId(): string | undefined {
    const id = 'id' in this.context ? this.context.id : undefined;

    return id === undefined || id === null ? undefined : String(id);
  }

  emitter<
    Event extends { entityKind: string; type: string; id?: string } =
      DurabilityLifecycleEvent,
  >(
    hook: ((event: Event) => void | Promise<void>) | undefined
  ): (event: Event) => void {
    return createEmitter<Event>(hook, (promise) =>
      this.context.waitUntil?.(promise)
    );
  }

  /** Applies a helper's SQLite migrations. */
  migrateSchema(
    capability: MigrationCapability,
    migrations: DurableMigrations
  ): void {
    // Helpers of one kind on one scheduler share their tables; checking the
    // schema again for each would only add statements to every construction.
    if (this.migrated.has(capability)) {
      return;
    }

    if (!isSchemaCurrent(this.sql, capability, migrations)) {
      migrateCapability(this.storage, capability, migrations, undefined);
    }

    this.migrated.add(capability);
  }

  transactionSync<T>(write: (sql: SqlStorage) => T): T {
    this.assertNotDestroyed();

    return this.storage.transactionSync(() => write(this.sql));
  }

  private assertNotDestroyed(): void {
    if (this.destroyed) {
      throw new DurabilityDestroyedError();
    }
  }

  assertAcceptingWork(): void {
    if (this.destroying) {
      throw new DurabilityDestroyedError();
    }
  }

  destroy(waitMs = defaultDestroyWaitMs): Promise<void> {
    assertPositiveInteger('waitMs', waitMs);

    if (!this.destroying) {
      // A participant's stop hook can synchronously call another helper.
      let finish!: (deletion: Promise<void>) => void;
      this.destroying = new Promise<void>((resolve) => {
        finish = resolve;
      });

      finish(this.deleteEverything(waitMs));
    }

    return this.destroying;
  }

  private async deleteEverything(waitMs: number): Promise<void> {
    this.scheduleEarlyAlarm(undefined);
    const abandoned = new AbortController();

    const settled = Promise.allSettled([
      ...this.participants.map((participant) =>
        participant.stop?.(abandoned.signal)
      ),
      ...[...this.executions].map((execution) => execution.settled),
      this.alarmRefresh,
    ]);

    const waited = await this.timer
      .withTimeout(settled, waitMs, () => new DurabilityDestroyedError())
      .catch((error: unknown) => error);

    if (isErrorInstance(waited, DurabilityDestroyedError)) {
      abandoned.abort(waited);

      for (const execution of this.executions) {
        execution.controller?.abort(waited);
      }

      reportFailure(
        'durability.destroy.work_abandoned',
        { waitMs, attempts: this.executions.size },
        waited
      );
    }

    // The platform rejects deleteAll() inside a storage transaction, and one
    // that committed afterwards would write into the emptied database.
    while (this.openTransactions.size > 0) {
      // eslint-disable-next-line no-await-in-loop
      await Promise.allSettled([...this.openTransactions]);
    }

    this.destroyed = true;

    // Made in one turn, the two deletions commit together.
    const storageDeleted = this.storage.deleteAll();
    const alarmDeleted = this.writeAlarm('delete');
    await Promise.all([storageDeleted, alarmDeleted]);
  }

  async transaction<T>(write: (sql: SqlStorage) => T): Promise<T> {
    this.assertNotDestroyed();

    const committed = this.storage.transaction(async (transaction) => {
      const value = write(this.sql);
      await this.reconcilePhysicalAlarm(transaction);

      return value;
    });

    const committedValue = await this.trackTransaction(committed);
    this.refreshEarlyAlarm();

    return committedValue;
  }

  /**
   * Runs synchronous writes and arms the physical alarm for them in one
   * synchronous transaction, without reading the alarm. On a SQLite-backed
   * object the writes and the alarm change commit with everything else the
   * object wrote in the same turn, and inside the caller's transaction they
   * join it. A `write` that throws rolls back alone, alarm change included.
   *
   * The alarm is armed from the time this engine last read or wrote, so a call
   * that leaves it where it is costs no alarm write. It is never deleted while
   * an alarm handler runs.
   */
  commit<T>(write: (sql: SqlStorage) => T): T {
    this.assertNotDestroyed();

    if (this.commitDepth > 0) {
      return this.transactionSync(write);
    }

    const alarmBefore = this.knownAlarm;
    let timer: number | undefined;
    let result: T;
    this.commitDepth += 1;

    try {
      result = this.storage.transactionSync(() => {
        const written = write(this.sql);
        const pending = this.channels.earliestPending();
        timer = pending.timer;
        this.armKnownAlarm(pending.physical);

        return written;
      });
    } catch (error) {
      this.knownAlarm = alarmBefore;
      throw error;
    } finally {
      this.commitDepth -= 1;
    }

    this.scheduleEarlyAlarm(timer);
    this.checkKnownAlarm();

    return result;
  }

  hasUndelivered(): boolean {
    // A deployment can detach a channel or switch its mode while messages
    // are still pending. Destruction must wait for those rows too.
    return ['durability_outbox', 'durability_outbox_queue'].some((table) => {
      const exists =
        this.sql
          .exec(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            table
          )
          .toArray().length > 0;

      return (
        exists &&
        this.sql.exec(`SELECT 1 FROM ${table} LIMIT 1`).toArray().length > 0
      );
    });
  }

  private async writeAlarm(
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
      this.knownAlarm = undefined;
      throw error;
    }
  }

  private armKnownAlarm(physicalNextAt: number | undefined): void {
    const change = this.alarmChange(
      this.knownAlarm,
      physicalNextAt,
      Date.now()
    );

    // Deleting a running alarm would cancel redelivery if the handler fails.
    if (
      change === undefined ||
      (change === 'delete' && this.activeAlarms > 0)
    ) {
      return;
    }

    void this.writeAlarm(change).catch((error: unknown) =>
      reportFailure('durability.alarm.arm_failed', {}, error)
    );
  }

  /**
   * A caller's transaction that rolls back after {@link commit} returned also
   * undoes the alarm write, which nothing reports. Reading the alarm once the
   * synchronous work around the commit is over finds that, and reconciles so
   * that work committed since is not left without an alarm.
   */
  private checkKnownAlarm(): void {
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
          this.destroying ||
          this.alarmCheckRequested ||
          writes !== this.alarmWrites
        ) {
          return;
        }

        if (this.activeAlarms > 0) {
          this.refreshEarlyAlarm();

          return;
        }

        // Two caller rollbacks can leave storage and the cache agreeing on
        // null even though a commit between them left a pending row.
        this.knownAlarm = alarm;
        const pending = this.channels.earliestPending();

        if (
          this.alarmChange(alarm, pending.physical, Date.now()) === undefined
        ) {
          this.scheduleEarlyAlarm(pending.timer);

          return;
        }

        await this.scheduleNextAlarm();
      })
      .catch(onError)
      .finally(() => {
        this.checkingAlarm = false;

        if (this.alarmCheckRequested && !this.destroying) {
          this.checkKnownAlarm();
        }
      });

    this.waitUntil(check, onError);
  }

  private trackTransaction<T>(committed: Promise<T>): Promise<T> {
    this.openTransactions.add(committed);
    const settled = () => this.openTransactions.delete(committed);

    void committed.then(settled, () => {
      // A rollback may have undone the physical alarm write.
      this.knownAlarm = undefined;
      settled();
    });

    return committed;
  }

  private alarmChange(
    current: number | null | undefined,
    next: number | undefined,
    now: number
  ): number | 'delete' | undefined {
    if (next === undefined) {
      return current === null ? undefined : 'delete';
    }

    const target = Math.max(next, now + this.options.alarmMinDelayMs);

    // Preserve a fallback inside this range so frequent reconciliation cannot push it later.
    if (
      current !== undefined &&
      current !== null &&
      current >= next &&
      current <= target
    ) {
      return undefined;
    }

    return target;
  }

  private async reconcilePhysicalAlarm(
    physicalAlarm: PhysicalAlarm
  ): Promise<void> {
    // A synchronous commit can change both the rows and the alarm during
    // getAlarm. Read the rows only once the alarm snapshot is current.
    let writes: number;
    let current: number | null;

    do {
      writes = this.alarmWrites;
      // eslint-disable-next-line no-await-in-loop
      current = await physicalAlarm.getAlarm();
    } while (writes !== this.alarmWrites);

    this.knownAlarm = current;
    const next = this.channels.earliestPending().physical;
    const change = this.alarmChange(current, next, Date.now());

    if (change !== undefined) {
      await this.writeAlarm(change, physicalAlarm);
    }
  }

  private scheduleEarlyAlarm(timestamp: number | undefined): void {
    if (this.earlyAlarm?.timestamp === timestamp) {
      return;
    }

    if (this.earlyAlarm) {
      this.earlyAlarm.cancel();
      this.earlyAlarm = undefined;
    }

    if (timestamp === undefined || this.destroying) {
      return;
    }

    const delay = timestamp - Date.now();

    // Without liveTimers the in-memory timer only covers the sub-min-delay
    // window; the physical alarm handles everything beyond it. With liveTimers
    // it fires at the exact due time no matter how far out.
    if (!this.liveTimers && delay >= this.options.alarmMinDelayMs) {
      return;
    }

    const cancel = this.timer.schedule(() => {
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

      const execution = this.alarm().catch(onError);
      this.waitUntil(execution, onError);
    }, delay);

    this.earlyAlarm = { timestamp, cancel };
  }

  refreshEarlyAlarm(): void {
    this.scheduleEarlyAlarm(this.channels.earliestPending().timer);
  }

  scheduleNextAlarm(): Promise<void> {
    if (this.destroyed) {
      return Promise.resolve();
    }

    this.alarmRefreshRequested = true;

    if (this.alarmRefresh) {
      return this.alarmRefresh;
    }

    this.alarmRefresh = (async () => {
      try {
        do {
          // eslint-disable-next-line no-await-in-loop
          await this.transaction(() => {
            this.alarmRefreshRequested = false;
          });
        } while (this.alarmRefreshRequested);
      } finally {
        this.alarmRefresh = undefined;
      }
    })();

    return this.alarmRefresh;
  }

  /**
   * Aborts matching active handlers, then deletes one kind's records created
   * before the timestamp and reconciles the alarm in the same transaction.
   */
  async purge(
    table: DurableTable,
    before: number,
    active: Map<string, ActiveExecution>,
    abortReason: string
  ): Promise<number> {
    if (!Number.isSafeInteger(before) || before < 0) {
      throw new RangeError('timestamp must be a non-negative safe integer');
    }

    for (const running of active.values()) {
      if (running.createdAt < before) {
        running.controller?.abort(new Error(abortReason));
      }
    }

    const where = `created_at < ?${channelClause(table)}`;
    const params = [before, ...channelBindings(table)];

    const removed = await this.transaction((sql) => {
      const { count } = v.parse(
        countRowSchema,
        sql
          .exec(
            `SELECT COUNT(*) AS count FROM ${table.name} WHERE ${where}`,
            ...params
          )
          .toArray()[0]
      );

      sql.exec(`DELETE FROM ${table.name} WHERE ${where}`, ...params);
      deleteStaleMemos(sql, table);

      return count;
    });

    if (removed > 0) {
      for (const key of this.watchers.get(tableOwner(table))?.keys() ?? []) {
        this.notify(table, key);
      }
    }

    return removed;
  }

  /** In-memory only: listeners never survive eviction. */
  watch(
    table: DurableTable,
    key: string,
    listener: SettlementListener
  ): () => void {
    const owner = tableOwner(table);

    const byKey =
      this.watchers.get(owner) ?? new Map<string, Set<SettlementListener>>();

    this.watchers.set(owner, byKey);
    const listeners = byKey.get(key) ?? new Set<SettlementListener>();
    byKey.set(key, listeners);
    listeners.add(listener);

    return () => {
      listeners.delete(listener);

      if (listeners.size === 0 && byKey.get(key) === listeners) {
        byKey.delete(key);
      }
    };
  }

  /** Call only after the change has committed. */
  notify(table: DurableTable, key: string, completed?: ExecutionRow): void {
    for (const listener of this.watchers.get(tableOwner(table))?.get(key) ??
      []) {
      listener(completed);
    }
  }

  tryAcquirePermit(): (() => void) | undefined {
    if (this.availablePermits <= 0) {
      return undefined;
    }

    this.availablePermits -= 1;

    return this.createRelease();
  }

  acquirePermit(): Promise<() => void> {
    const release = this.tryAcquirePermit();

    if (release) {
      return Promise.resolve(release);
    }

    return new Promise((resolve) => {
      this.permitWaiters.push(resolve);
    });
  }

  private createRelease(): () => void {
    let released = false;

    return () => {
      if (released) {
        return;
      }

      released = true;
      this.availablePermits += 1;

      if (this.availablePermits <= 0) {
        return;
      }

      const waiter = this.permitWaiters.shift();

      if (waiter) {
        this.availablePermits -= 1;
        waiter(this.createRelease());
      }
    };
  }

  async runConcurrent<Item>(
    items: Item[],
    worker: (item: Item) => Promise<void>
  ): Promise<void> {
    let nextIndex = 0;
    await Promise.all(
      Array.from(
        { length: Math.min(this.options.alarmConcurrency, items.length) },
        async () => {
          while (nextIndex < items.length) {
            const item = items[nextIndex++];

            if (item !== undefined) {
              // eslint-disable-next-line no-await-in-loop
              await worker(item);
            }
          }
        }
      )
    );
  }

  async alarm(info?: AlarmInvocationInfo): Promise<void> {
    if (this.destroying) {
      return;
    }

    // The platform abandons an alarm after a fixed number of redeliveries of
    // the same alarm time, counting runs that die without throwing, such as
    // one that exceeds a memory or CPU limit. A new alarm time has a budget of
    // its own, so a redelivered run arms one before doing anything else.
    if (info?.isRetry && !(await this.armFallbackAlarm())) {
      reportFailure(
        'durability.alarm.renew_failed',
        { retryCount: info.retryCount },
        new Error('Could not arm a new alarm for a redelivered run')
      );
    }

    if (this.destroying) {
      return;
    }

    try {
      await this.runAlarm(info);
      this.failedRuns = 0;
    } catch (error) {
      if (this.destroying) {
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
      this.notifyAlarmRetry(serializeError(error), info);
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

    const objectId = this.objectId();

    const info: AlarmRetryInfo = {
      error,
      retryInMs: this.options.alarmMinDelayMs,
    };

    if (invocation !== undefined) {
      info.retryCount = invocation.retryCount;
      info.isRetry = invocation.isRetry;
    }

    if (objectId !== undefined) {
      info.objectId = objectId;
    }

    const report = (cause: unknown): void =>
      reportFailure(
        'durability.alarm.retry_hook_failed',
        { retryInMs: info.retryInMs },
        cause
      );

    try {
      const result = hook(info);

      if (result !== undefined) {
        this.waitUntil(Promise.resolve(result).catch(report), report);
      }
    } catch (hookError) {
      report(hookError);
    }
  }

  /**
   * Runs every participant's due work, hands off to a fresh alarm if the
   * invocation approaches its wall-time limit, and re-arms the physical alarm.
   */
  private async runAlarm(info?: AlarmInvocationInfo): Promise<void> {
    const startedAt = Date.now();
    const handoff = Symbol('alarm handoff');
    let cancelTimeout: (() => void) | undefined;
    let result: void | typeof handoff;
    this.activeAlarms += 1;

    try {
      const execution = Promise.all(
        this.participants.map((participant) =>
          participant.runDue(startedAt, info)
        )
      ).then(() => undefined);

      void execution.catch(() => undefined);

      const remaining = this.options.alarmHandoffMs - (Date.now() - startedAt);

      result = await Promise.race([
        execution,
        new Promise<typeof handoff>((resolve) => {
          cancelTimeout = this.timer.schedule(
            () => resolve(handoff),
            remaining
          );
        }),
      ]);
    } finally {
      cancelTimeout?.();
      this.activeAlarms -= 1;
    }

    if (this.destroying) {
      return;
    }

    if (result === handoff) {
      await this.armForHandoff(Date.now());

      return;
    }

    await this.scheduleNextAlarm();
  }

  private async armFallbackAlarm(): Promise<boolean> {
    if (this.destroying) {
      return false;
    }

    try {
      await this.writeAlarm(Date.now() + this.options.alarmMinDelayMs);

      return true;
    } catch {
      return false;
    }
  }

  private armForHandoff(timestamp: number): Promise<void> {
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

  startExecution<Result>(
    spec: ExecutionSpec<Result>,
    eagerPermit?: () => void
  ): Promise<void> {
    if (this.destroying) {
      return Promise.resolve();
    }

    const { key, row } = spec;
    let settleActive!: () => void;

    const settled = new Promise<void>((resolve) => {
      settleActive = resolve;
    });

    const activeExecution: ActiveExecution = {
      generation: row.generation_id,
      createdAt: row.created_at,
      settled,
    };

    spec.active.set(key, activeExecution);
    this.executions.add(activeExecution);
    this.channels.trackActive(
      spec.table.name,
      activeKey(spec.table.channel, key)
    );

    const execution = this.attempts.run(
      spec,
      activeExecution,
      settleActive,
      eagerPermit
    );

    void settled.finally(() => {
      this.executions.delete(activeExecution);

      if (spec.active.get(key) === activeExecution) {
        spec.active.delete(key);
        this.channels.releaseActive(
          spec.table.name,
          activeKey(spec.table.channel, key)
        );
      }

      // oxlint-disable-next-line durability/no-deferred-storage-writes
      void this.scheduleNextAlarm().catch((error) =>
        reportFailure(
          'durability.scheduler.refresh_failed',
          { table: spec.table.name, key },
          error
        )
      );
    });

    return execution;
  }
}
