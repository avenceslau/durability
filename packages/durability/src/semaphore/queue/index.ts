import { traceLifecycle, traceMethods } from '../../shared/dev.js';
import { reportFailure, serializeError } from '../../shared/errors.js';
import { durabilitySemaphoreQueueMigrations } from '../migrations.js';
import {
  migrateCapability,
  type DurabilityMigrationResult,
} from '../../shared/migrations.js';
import { DurabilityOutbox } from '../../outbox/index.js';
import { assertPositiveInteger } from '../../shared/policy.js';
import {
  isFunction,
  isNonEmptyString,
  isString,
} from '../../shared/predicates.js';
import {
  DurabilityScheduler,
  assertChannel,
  defaultChannel,
  engineFor,
  type Engine,
} from '../../scheduler/index.js';
import type { PermitRequest } from '../protocol.js';
import { deserialize, serialize } from '../../shared/serialization.js';
import { QueueStore, type QueueItemRow } from './store.js';
import type { DurableTable } from '../../shared/storage.js';
import { exponential, jitter } from '../../utils.js';
import { QueueAttempts, maxDelayMs } from './attempts.js';
import { QueueClaims } from './claims.js';
import { outboxChannelFor, QueueReports, type Report } from './reports.js';
import { QueueRequests } from './requests.js';
import type {
  AdmittedItem,
  DurabilitySemaphoreQueueConfig,
  DurabilitySemaphoreQueueEvent,
  SemaphoreInput,
  SemaphoreItemStatus,
} from './types.js';

export type {
  AdmittedItem,
  DurabilitySemaphoreQueueConfig,
  DurabilitySemaphoreQueueEvent,
  SemaphoreHolder,
  SemaphoreInput,
  SemaphoreItemStatus,
} from './types.js';

const queueItemsTable: DurableTable = {
  name: 'durability_semaphore_queue_items',
  key: 'id',
};

/** Half the holder's default grantTimeoutMs. */
const maxReportRetryMs = 5_000;

/**
 * A composable DO capability for the client side of {@link DurabilitySemaphore}:
 * queues items per semaphore key in arrival order, asks the holder for
 * permits, and hands admitted items to the application. Claims and releases
 * are published to the holder through an internal outbox channel as
 * cumulative counts, so nothing is lost or double-counted across retries.
 */
export class DurabilitySemaphoreQueue<Body = unknown> {
  readonly #engine: Engine;
  readonly #store: QueueStore;
  readonly #requests: QueueRequests;
  readonly #admit: DurabilitySemaphoreQueueConfig<Body>['admit'];
  readonly #finished: DurabilitySemaphoreQueueConfig<Body>['finished'];
  readonly #finishedCheckMs: number;
  readonly #maxAdmitBatch: number;
  readonly #attempts: QueueAttempts;
  readonly #emit: (event: DurabilitySemaphoreQueueEvent) => void;
  readonly #reports: QueueReports;
  readonly #claims: QueueClaims;
  #notifying: Promise<void> | undefined;
  #checking: Promise<void> | undefined;

  constructor(config: DurabilitySemaphoreQueueConfig<Body>) {
    const channel = assertChannel(
      'Semaphore queue',
      config.channel ?? defaultChannel
    );

    if (!isNonEmptyString(config.clientId)) {
      throw new TypeError('clientId must be a non-empty string');
    }

    if (!isFunction(config.admit)) {
      throw new TypeError('Semaphore queue requires an admit function');
    }

    const server = config.server;

    const identity: Pick<PermitRequest, 'v' | 'clientId' | 'clientChannel'> =
      channel === defaultChannel
        ? { v: 1, clientId: config.clientId }
        : {
            v: 2,
            clientId: config.clientId,
            clientChannel: channel,
          };

    this.#admit = config.admit;

    if (config.finished !== undefined && !isFunction(config.finished)) {
      throw new TypeError('finished must be a function');
    }

    this.#finished = config.finished;
    this.#finishedCheckMs = config.finishedCheckMs ?? 60_000;
    assertPositiveInteger('finishedCheckMs', this.#finishedCheckMs);

    if (this.#finishedCheckMs > maxDelayMs) {
      throw new RangeError(`finishedCheckMs must be at most ${maxDelayMs}`);
    }

    this.#maxAdmitBatch = config.maxAdmitBatch ?? 100;
    assertPositiveInteger('maxAdmitBatch', this.#maxAdmitBatch);

    const attemptTimeoutMs = config.attemptTimeoutMs ?? 60_000;
    assertPositiveInteger('attemptTimeoutMs', attemptTimeoutMs);

    if (attemptTimeoutMs > maxDelayMs) {
      throw new RangeError(`attemptTimeoutMs must be at most ${maxDelayMs}`);
    }

    const delay =
      config.retries?.delay ??
      ((attempt: number) => jitter(exponential(attempt)));

    // The internal outbox must share this helper's engine, so a private
    // scheduler is created explicitly instead of letting each attach its own.
    const scheduler = config.scheduler ?? new DurabilityScheduler(config);
    this.#engine = engineFor({ scheduler });
    this.#store = new QueueStore(this.#engine.sql, channel);
    this.#emit = traceLifecycle(
      this.#engine.emitter<DurabilitySemaphoreQueueEvent>(
        config.onLifecycleEvent
      )
    );
    this.#engine.migrateSchema(
      'semaphoreQueue',
      durabilitySemaphoreQueueMigrations
    );

    this.#attempts = new QueueAttempts(
      this.#engine,
      attemptTimeoutMs,
      (attempt) => delay.call(this, attempt)
    );

    const outbox = new DurabilityOutbox<Report>({
      scheduler,
      channel: outboxChannelFor(channel),
      publish: (entries) =>
        this.#requests.publishReports(entries, () => this.#notify()),
      // A claim the holder has not heard about within its grant window is
      // reclaimed, so reports retry well inside it instead of backing off for minutes.
      retries: {
        delay: (attempt) =>
          Math.min(this.#attempts.retryDelay(attempt), maxReportRetryMs),
      },
    });

    this.#reports = new QueueReports(this.#engine, outbox);
    this.#claims = new QueueClaims(this.#engine, this.#store, this.#reports);
    this.#requests = new QueueRequests(
      this.#engine,
      this.#store,
      this.#claims,
      server,
      identity,
      this.#attempts,
      this.#emit
    );

    this.#engine.registerChannel({
      table: queueItemsTable,
      channelTables: [
        'durability_semaphore_queue_grants',
        'durability_semaphore_queue_keys',
        'durability_semaphore_queue_leases',
      ],
      channel,
      helper: 'A semaphore queue',
      runDue: (now) => this.#runDue(now),
      nextPendingAt: () =>
        this.#store.nextPendingAt({
          unnotified: true,
          notified: this.#finished !== undefined,
        }),
      nextTimerAt: () =>
        this.#store.nextPendingAt({
          unnotified: this.#notifying === undefined,
          notified:
            this.#finished !== undefined && this.#checking === undefined,
        }),
    });
  }

  static migrate(
    context: Pick<DurableObjectState, 'storage'>,
    target?: string | null
  ): DurabilityMigrationResult {
    return migrateCapability(
      context.storage,
      'semaphoreQueue',
      durabilitySemaphoreQueueMigrations,
      target
    );
  }

  alarm(info?: AlarmInvocationInfo): Promise<void> {
    return this.#engine.alarm(info);
  }

  /**
   * Durably accepts items. Each is admitted once the holder confirms a
   * permit; items whose key already holds unclaimed permits skip the request.
   */
  async enqueue(
    items: readonly SemaphoreInput<Body>[]
  ): Promise<{ queued: string[]; duplicates: string[] }> {
    const rows = items.map((item): QueueItemRow => {
      const id = item.id ?? crypto.randomUUID();

      if (
        !isNonEmptyString(id) ||
        !isNonEmptyString(item.key) ||
        (item.group !== undefined && !isString(item.group))
      ) {
        throw new TypeError(
          'Semaphore items need a non-empty id, a semaphore key, and a string group'
        );
      }

      const now = Date.now();

      return {
        id,
        key: item.key,
        grp: item.group ?? '',
        payload: serialize(item.body),
        status: 'queued',
        grant_id: null,
        lease_id: null,
        created_at: now,
        admitted_at: null,
        notified: 0,
        attempt: 0,
        next_attempt_at: now,
      };
    });

    const { queued, duplicates } = await this.#engine.transaction(() => {
      const store = this.#store;
      const inserted: QueueItemRow[] = [];
      const existing: string[] = [];

      for (const row of rows) {
        if (store.insertItem(row)) {
          inserted.push(row);
        } else {
          existing.push(row.id);
        }
      }

      for (const key of new Set(inserted.map((row) => row.key))) {
        this.#claims.claimLocally(key);
        this.#claims.refreshKey(key);
      }

      return { queued: inserted, duplicates: existing };
    });

    for (const row of queued) {
      this.#emit({
        entityKind: 'semaphore_item',
        type: 'queued',
        timestamp: row.created_at,
        id: row.id,
        key: row.key,
        group: row.grp,
      });
    }

    return { queued: queued.map((row) => row.id), duplicates };
  }

  /** The item finished: its permit returns to the holder. Idempotent. */
  async release(id: string): Promise<boolean> {
    const released = await this.#engine.transaction(() => {
      const store = this.#store;
      const item = store.getItem(id);

      if (!item || item.status !== 'admitted') {
        return undefined;
      }

      store.removeItem(id);

      if (item.lease_id !== null) {
        const lease = store.getLease(item.lease_id);

        if (lease) {
          const returned = lease.released + 1;

          // A spent lease is retired; its row is dropped later, in #runDue.
          const updated = {
            ...lease,
            released: returned,
            expires_at:
              returned >= lease.permits
                ? Math.min(lease.expires_at, Date.now())
                : lease.expires_at,
          };

          store.updateLease(updated);
          this.#reports.stageLease(updated);
        }
      } else if (item.grant_id !== null) {
        const grant = store.getGrant(item.grant_id);

        if (grant) {
          const updated = { ...grant, released: grant.released + 1 };
          store.updateGrant(updated);
          this.#reports.stageGrant(updated);
        }
      }

      return item;
    });

    if (!released) {
      return false;
    }

    this.#emit({
      entityKind: 'semaphore_item',
      type: 'released',
      timestamp: Date.now(),
      id,
      key: released.key,
      group: released.grp,
    });

    return true;
  }

  /** Removes a still-queued item. False once it counts against a grant. */
  async cancel(id: string): Promise<boolean> {
    const cancelled = await this.#engine.transaction(() => {
      const store = this.#store;
      const item = store.getItem(id);

      if (!item || item.status !== 'queued') {
        return undefined;
      }

      store.removeItem(id);
      this.#claims.refreshKey(item.key);

      return item;
    });

    if (!cancelled) {
      return false;
    }

    this.#emit({
      entityKind: 'semaphore_item',
      type: 'cancelled',
      timestamp: Date.now(),
      id,
      key: cancelled.key,
      group: cancelled.grp,
    });

    return true;
  }

  async status(id: string): Promise<SemaphoreItemStatus | undefined> {
    const item = this.#store.getItem(id);

    if (!item) {
      return undefined;
    }

    if (item.status === 'admitted') {
      return {
        state: 'admitted',
        enqueuedAt: item.created_at,
        admittedAt: item.admitted_at ?? item.created_at,
      };
    }

    if (item.status === 'claiming') {
      return { state: 'claiming', enqueuedAt: item.created_at };
    }

    const blocked = this.#requests.blockedReason(item.key, item.grp);

    return blocked === undefined
      ? { state: 'queued', enqueuedAt: item.created_at }
      : { state: 'queued', enqueuedAt: item.created_at, blocked };
  }

  async usage(): Promise<Record<QueueItemRow['status'], number>> {
    return this.#store.countItems();
  }

  async #runDue(now: number): Promise<void> {
    // A spent lease row is kept as long as a late reply could still refer to
    // it; deleted sooner, an older echo of the live lease would insert it again.
    this.#engine.transactionSync(() => {
      this.#store.removeSpentLeases(now - this.#attempts.timeoutMs);
    });
    const keys = this.#store.listDueKeys(now);
    await Promise.all([
      this.#notify(),
      this.#releaseFinished(now),
      this.#claims.renewLeases(now),
      ...this.#requests.requestDue(keys),
    ]);
  }

  /** Releases admitted items `finished` reports done, one check at a time. */
  async #releaseFinished(now: number): Promise<void> {
    if (this.#checking) {
      return this.#checking;
    }

    const finished = this.#finished;

    if (!finished || this.#store.listCheckDue(now, 1).length === 0) {
      return;
    }

    this.#checking = this.#checkFinished(now, finished).finally(() => {
      this.#checking = undefined;

      return this.#engine.scheduleNextAlarm();
    });

    return this.#checking;
  }

  async #checkFinished(
    now: number,
    finished: NonNullable<DurabilitySemaphoreQueueConfig<Body>['finished']>
  ): Promise<void> {
    // Schedule the next check before asking, as admit() claims its batch: rows
    // left due while finished() runs would re-arm the alarm at once.
    const later = now + this.#finishedCheckMs;

    const due = await this.#engine.transaction(() => {
      const rows = this.#store.listCheckDue(now, this.#maxAdmitBatch);

      for (const row of rows) {
        this.#store.updateItem({ ...row, next_attempt_at: later });
      }

      return rows;
    });

    if (due.length === 0) {
      return;
    }

    let done: string[] = [];

    try {
      done = await this.#attempts.deadline('finished', () =>
        finished(due.map((row) => row.id))
      );
    } catch (error) {
      reportFailure(
        'durability.semaphore_queue.finished_failed',
        { count: due.length },
        error
      );
    }

    const asked = new Set(due.map((row) => row.id));

    for (const id of new Set(done)) {
      if (asked.has(id)) {
        // eslint-disable-next-line no-await-in-loop
        await this.release(id);
      }
    }
  }

  /** Hands admitted, unnotified items to `admit()`, one batch at a time. */
  async #notify(): Promise<void> {
    if (this.#notifying) {
      return this.#notifying;
    }

    const due = this.#store.listUnnotified(Date.now(), this.#maxAdmitBatch);

    if (due.length === 0) {
      return;
    }

    this.#notifying = this.#notifyBatch(due).finally(() => {
      this.#notifying = undefined;

      return this.#engine.scheduleNextAlarm();
    });

    return this.#notifying;
  }

  async #notifyBatch(due: QueueItemRow[]): Promise<void> {
    const release = await this.#engine.acquirePermit();

    try {
      const deadline = Date.now() + this.#attempts.timeoutMs;

      // Claim the batch so a concurrent alarm cannot notify the same items.
      const claimed = await this.#engine.transaction(() => {
        const rows: QueueItemRow[] = [];

        for (const item of due) {
          const current = this.#store.getItem(item.id);

          if (!current || current.status !== 'admitted' || current.notified) {
            continue;
          }

          const row = {
            ...current,
            attempt: current.attempt + 1,
            next_attempt_at: deadline,
          };

          this.#store.updateItem(row);
          rows.push(row);
        }

        return rows;
      });

      if (claimed.length === 0) {
        return;
      }

      const admitted = claimed.map(
        (row): AdmittedItem<Body> => ({
          id: row.id,
          key: row.key,
          group: row.grp,
          // SAFETY: enqueue is the only writer of item payloads, each
          // serialized from a Body.
          body: deserialize(row.payload) as Body,
          enqueuedAt: row.created_at,
          admittedAt: row.admitted_at ?? row.created_at,
          via: row.lease_id === null ? 'grant' : 'lease',
        })
      );

      let failure: unknown;

      try {
        await this.#attempts.deadline('admit', () => this.#admit(admitted));
      } catch (error) {
        failure = error;
      }

      await this.#engine.transaction(() => {
        for (const row of claimed) {
          const current = this.#store.getItem(row.id);

          if (!current || current.attempt !== row.attempt) {
            continue;
          }

          this.#store.updateItem(
            failure === undefined
              ? {
                  ...current,
                  notified: 1,
                  next_attempt_at: Date.now() + this.#finishedCheckMs,
                }
              : {
                  ...current,
                  next_attempt_at:
                    Date.now() + this.#attempts.retryDelay(row.attempt),
                }
          );
        }
      });

      if (failure !== undefined) {
        reportFailure(
          'durability.semaphore_queue.admit_failed',
          { count: claimed.length, error: serializeError(failure).message },
          failure
        );

        return;
      }

      for (const item of admitted) {
        this.#emit({
          entityKind: 'semaphore_item',
          type: 'admitted',
          timestamp: item.admittedAt,
          id: item.id,
          key: item.key,
          group: item.group,
          waitMs: Math.max(0, item.admittedAt - item.enqueuedAt),
        });
      }
    } finally {
      release();
    }
  }
}

traceMethods(DurabilitySemaphoreQueue.prototype, 'DurabilitySemaphoreQueue');
