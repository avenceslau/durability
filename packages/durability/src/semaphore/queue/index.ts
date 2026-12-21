import { traceLifecycle, traceMethods } from '../../shared/dev.js';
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
import { serialize } from '../../shared/serialization.js';
import { QueueStore, type QueueItemRow } from './store.js';
import type { DurableTable } from '../../shared/storage.js';
import { exponential, jitter } from '../../utils.js';
import { QueueAdmission } from './admission.js';
import { QueueAttempts, maxDelayMs } from './attempts.js';
import { QueueClaims } from './claims.js';
import { outboxChannelFor, QueueReports, type Report } from './reports.js';
import { QueueRequests } from './requests.js';
import type {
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

const defaultFinishedCheckMs = 60_000;
const defaultMaxAdmitBatch = 100;
const defaultAttemptTimeoutMs = 60_000;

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
  readonly #admission: QueueAdmission<Body>;
  readonly #attempts: QueueAttempts;
  readonly #emit: (event: DurabilitySemaphoreQueueEvent) => void;
  readonly #reports: QueueReports;
  readonly #claims: QueueClaims;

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

    const admit = config.admit;

    if (config.finished !== undefined && !isFunction(config.finished)) {
      throw new TypeError('finished must be a function');
    }

    const finished = config.finished ?? null;
    const finishedCheckMs = config.finishedCheckMs ?? defaultFinishedCheckMs;
    assertPositiveInteger('finishedCheckMs', finishedCheckMs);

    if (finishedCheckMs > maxDelayMs) {
      throw new RangeError(`finishedCheckMs must be at most ${maxDelayMs}`);
    }

    const maxAdmitBatch = config.maxAdmitBatch ?? defaultMaxAdmitBatch;
    assertPositiveInteger('maxAdmitBatch', maxAdmitBatch);

    const attemptTimeoutMs = config.attemptTimeoutMs ?? defaultAttemptTimeoutMs;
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
        config.onLifecycleEvent ?? null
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

    this.#admission = new QueueAdmission<Body>(
      this.#engine,
      this.#store,
      this.#attempts,
      {
        admit: admit.bind(this),
        finished,
        finishedCheckMs,
        maxAdmitBatch,
      },
      this.#emit
    );

    const outbox = new DurabilityOutbox<Report>({
      scheduler,
      channel: outboxChannelFor(channel),
      publish: (entries) =>
        this.#requests.publishReports(entries, () => this.#admission.notify()),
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
          notified: finished !== null,
        }),
      nextTimerAt: () => this.#admission.nextTimerAt(),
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

  alarm(invocation?: AlarmInvocationInfo): Promise<void> {
    return this.#engine.alarm(invocation);
  }

  /**
   * Durably accepts items. Each is admitted once the holder confirms a
   * permit; items whose key already holds unclaimed permits skip the request.
   */
  async enqueue(
    inputs: readonly SemaphoreInput<Body>[]
  ): Promise<{ queued: string[]; duplicates: string[] }> {
    const rows = inputs.map((item): QueueItemRow => {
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
      const admitted = store.getItem(id);

      if (!admitted || admitted.status !== 'admitted') {
        return undefined;
      }

      store.removeItem(id);

      if (admitted.lease_id !== null) {
        const lease = store.getLease(admitted.lease_id);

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
      } else if (admitted.grant_id !== null) {
        const grant = store.getGrant(admitted.grant_id);

        if (grant) {
          const updated = { ...grant, released: grant.released + 1 };
          store.updateGrant(updated);
          this.#reports.stageGrant(updated);
        }
      }

      return admitted;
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
      const queued = store.getItem(id);

      if (!queued || queued.status !== 'queued') {
        return undefined;
      }

      store.removeItem(id);
      this.#claims.refreshKey(queued.key);

      return queued;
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
    const row = this.#store.getItem(id);

    if (!row) {
      return undefined;
    }

    if (row.status === 'admitted') {
      return {
        state: 'admitted',
        enqueuedAt: row.created_at,
        admittedAt: row.admitted_at ?? row.created_at,
      };
    }

    if (row.status === 'claiming') {
      return { state: 'claiming', enqueuedAt: row.created_at };
    }

    const blocked = this.#requests.blockedReason(row.key, row.grp);

    return blocked === undefined
      ? { state: 'queued', enqueuedAt: row.created_at }
      : { state: 'queued', enqueuedAt: row.created_at, blocked };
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
      this.#admission.notify(),
      this.#admission.releaseFinished(now, (id) => this.release(id)),
      this.#claims.renewLeases(now),
      ...this.#requests.requestDue(keys),
    ]);
  }
}

traceMethods(DurabilitySemaphoreQueue.prototype, 'DurabilitySemaphoreQueue');
