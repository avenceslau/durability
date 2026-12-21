import {
  SchedulerOptions,
  type DurabilityContext,
  type DurabilitySchedulerOptions,
} from './options.js';
import { traceStorage } from '../shared/dev.js';
import {
  DurabilityDestroyedError,
  isErrorInstance,
  reportFailure,
} from '../shared/errors.js';
import {
  createEmitter,
  type DurabilityLifecycleEvent,
} from '../shared/lifecycle.js';
import {
  isSchemaCurrent,
  migrate,
  migrateCapability,
  type MigrationCapability,
} from '../shared/migrations.js';
import { assertPositiveInteger } from '../shared/policy.js';
import { SharedTimer } from '../shared/timer.js';
import type { DurableMigrations } from '@durability/storage';
import type { PrimitiveSchema, SourceSchedule } from './define.js';
import {
  type Participant,
  type ChannelParticipant,
  type RegisteredSource,
  activeKey,
  ChannelParticipants,
} from './participants.js';
import {
  type ActiveExecution,
  type ExecutionSpec,
  Attempts,
} from './attempts.js';
import { AlarmRuns } from './alarm-run.js';
import { PhysicalAlarms } from './physical-alarm.js';
import { createPermitPool } from './permits.js';
import { createSettlementListeners } from './watchers.js';

const defaultDestroyWaitMs = 30_000;

export class Engine {
  /** Holds the timeouts of every helper on the object behind one native timer. */
  readonly timer = new SharedTimer();
  private context: DurabilityContext;
  private readonly storage: DurableObjectStorage;
  private readonly options = new SchedulerOptions();
  private readonly participants: (Participant | RegisteredSource)[] = [];
  private readonly claimedChannels = new Map<string, Set<string>>();
  private readonly migrated = new Set<MigrationCapability>();
  private readonly definitions = new Map<string, PrimitiveSchema>();
  private readonly permits = createPermitPool(this.options.alarmConcurrency);
  private alarmRefresh: Promise<void> | null = null;
  private alarmRefreshRequested = false;
  private readonly runs: AlarmRuns;
  private readonly physical: PhysicalAlarms;
  private commitDepth = 0;
  private readonly attempts: Attempts;
  private readonly executions = new Set<ActiveExecution>();
  private destroying: Promise<void> | null = null;
  private destroyed = false;
  private readonly listeners = createSettlementListeners(this);
  private readonly channels = new ChannelParticipants(this, this.participants);

  constructor(context: DurabilityContext, options: DurabilitySchedulerOptions) {
    this.context = context;
    this.storage = traceStorage(context.storage);
    const stopping = () => this.destroying !== null;
    this.attempts = new Attempts(this, stopping);
    this.physical = new PhysicalAlarms(
      this.storage,
      this,
      this.channels,
      this.options,
      stopping
    );
    this.runs = new AlarmRuns(
      this,
      this.options,
      this.participants,
      this.storage,
      stopping,
      this.physical
    );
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
    this.options.merge(options);
    this.permits.resize(this.options.alarmConcurrency);
  }

  register(participant: Participant): void {
    const { name } = participant.table;

    if (
      this.participants.some(
        (item) => 'table' in item && item.table.name === name
      )
    ) {
      throw new Error(`A ${name} helper is already attached to this scheduler`);
    }

    this.participants.push(participant);
  }

  registerSource(
    schema: PrimitiveSchema,
    channel: string,
    schedule: SourceSchedule | null
  ): void {
    this.assertAcceptingWork();
    const { name, migrations } = schema;
    const previous = this.definitions.get(name);

    if (previous && previous !== schema) {
      throw new Error(`Another primitive named "${name}" is already attached`);
    }

    if (!previous && migrations) {
      migrate(this.storage, migrations, {
        table: `durability_source_${name}_migrations`,
      });
    }

    this.definitions.set(name, schema);
    this.claimChannel(`primitive:${name}`, channel, name);

    if (schedule === null) {
      return;
    }

    const participant: RegisteredSource = {
      name,
      nextPendingAt: schedule.nextAt,
      waitingForPermit: false,
      runDue: (now) => this.runSource(schedule, participant, now),
    };

    this.participants.push(participant);
    this.runs.resume(schedule.nextAt, (cause) =>
      reportFailure('durability.source_resume_failed', { name, channel }, cause)
    );
  }

  private async runSource(
    schedule: SourceSchedule,
    participant: RegisteredSource,
    now: number
  ): Promise<void> {
    if (this.destroying !== null || participant.waitingForPermit) {
      return;
    }

    const due = participant.nextPendingAt(this.sql);

    if (due === null || due > now) {
      return;
    }

    const permit = this.tryAcquirePermit();
    participant.waitingForPermit = !permit;
    const release = permit ?? (await this.acquirePermit());
    participant.waitingForPermit = false;

    try {
      if (this.destroying !== null) {
        return;
      }

      // Another commit may have moved or removed the deadline during the wait.
      const timestamp = permit ? now : Date.now();
      const current = permit ? due : participant.nextPendingAt(this.sql);

      if (current !== null && current <= timestamp) {
        this.commit((sql) => schedule.runDue(sql, timestamp));
      }
    } finally {
      release();
    }
  }

  /** Reserves an instance identity, including for helpers that do not schedule work. */
  claimChannel(kind: string, channel: string, helperName: string): void {
    const claimed = this.claimedChannels.get(kind) ?? new Set<string>();

    if (claimed.has(channel)) {
      throw new Error(
        `${helperName} for channel "${channel}" is already attached to this scheduler`
      );
    }

    claimed.add(channel);
    this.claimedChannels.set(kind, claimed);
  }

  registerChannel(participant: ChannelParticipant): void {
    this.channels.registerChannel(participant);

    if (participant.nextPendingAt !== undefined) {
      const { table, channel, nextPendingAt } = participant;

      this.runs.resume(nextPendingAt, (cause) =>
        reportFailure(
          'durability.channel_resume_failed',
          { table: table.name, channel },
          cause
        )
      );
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
    hook: ((event: Event) => void | Promise<void>) | null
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
    this.runs.scheduleEarlyAlarm(null);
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
    while (this.physical.pendingTransactions.size > 0) {
      // eslint-disable-next-line no-await-in-loop
      await Promise.allSettled([...this.physical.pendingTransactions]);
    }

    this.destroyed = true;

    // Made in one turn, the two deletions commit together.
    const storageDeleted = this.storage.deleteAll();
    const alarmDeleted = this.physical.writeAlarm('delete');
    await Promise.all([storageDeleted, alarmDeleted]);
  }

  async transaction<T>(write: (sql: SqlStorage) => T): Promise<T> {
    this.assertNotDestroyed();

    const committed = this.storage.transaction(async (transaction) => {
      const written = write(this.sql);
      await this.physical.reconcilePhysicalAlarm(transaction, this.runs);

      return written;
    });

    const committedValue = await this.physical.trackTransaction(committed);
    this.refreshEarlyAlarm();

    return committedValue;
  }

  commit<T>(write: (sql: SqlStorage) => T): T {
    this.assertNotDestroyed();

    if (this.commitDepth > 0 || this.physical.readingAlarm) {
      return this.transactionSync(write);
    }

    this.commitDepth += 1;

    let committed: { result: T; timer: number | null };

    try {
      committed = this.physical.writeWithAlarm(write, this.runs);
    } finally {
      this.commitDepth -= 1;
    }

    this.runs.scheduleEarlyAlarm(committed.timer);
    this.physical.checkKnownAlarm(this.runs);

    return committed.result;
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

  refreshEarlyAlarm(): void {
    this.runs.scheduleEarlyAlarm(this.channels.earliestPending().timer);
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
        this.alarmRefresh = null;
      }
    })();

    return this.alarmRefresh;
  }

  readonly purge = this.listeners.purge;
  readonly watch = this.listeners.watch;
  readonly notify = this.listeners.notify;

  readonly tryAcquirePermit = this.permits.tryAcquirePermit;
  readonly acquirePermit = this.permits.acquirePermit;
  readonly runConcurrent = this.permits.runConcurrent;

  alarm(invocation?: AlarmInvocationInfo): Promise<void> {
    if (this.destroying) {
      return Promise.resolve();
    }

    return this.runs.alarm(invocation);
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
