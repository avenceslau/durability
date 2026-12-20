import type { OutboxEntry } from '../../outbox/index.js';
import { defaultChannel, type Engine } from '../../scheduler/index.js';
import { SemaphoreProtocolError } from '../errors.js';
import { reportFailure } from '../../shared/errors.js';
import { maxDemandEntries, maxGrantReports } from '../protocol.js';
import type {
  PermitGrant,
  PermitRequest,
  PermitSyncResult,
  SemaphoreBlockedReason,
} from '../protocol.js';
import type { QueueAttempts } from './attempts.js';
import { maxDemandItemsPerKey, type QueueClaims } from './claims.js';
import {
  grantReport,
  leaseReport,
  pairKey,
  reportsByKey,
  reportsForSync,
  type Report,
} from './reports.js';
import type { QueueStore } from './store.js';
import type {
  DurabilitySemaphoreQueueEvent,
  SemaphoreHolder,
} from './types.js';

const requestPage = <Entry>(entries: Entry[], page: number, limit: number) => {
  if (entries.length <= limit) {
    return { entries, paginated: false };
  }

  const start = (page % Math.ceil(entries.length / limit)) * limit;

  return { entries: entries.slice(start, start + limit), paginated: true };
};

export class QueueRequests {
  readonly #requesting = new Set<string>();
  readonly #blocked = new Map<string, SemaphoreBlockedReason>();

  constructor(
    private readonly engine: Pick<Engine, 'transaction' | 'waitUntil'>,
    private readonly store: QueueStore,
    private readonly claims: QueueClaims,
    private readonly server: SemaphoreHolder,
    private readonly identity: Pick<
      PermitRequest,
      'v' | 'clientId' | 'clientChannel'
    >,
    private readonly attempts: QueueAttempts,
    private readonly emit: (event: DurabilitySemaphoreQueueEvent) => void
  ) {}

  blockedReason(
    key: string,
    group: string
  ): SemaphoreBlockedReason | undefined {
    return this.#blocked.get(pairKey(key, group));
  }

  requestDue(keys: ReturnType<QueueStore['listDueKeys']>): Promise<void>[] {
    return keys
      .filter(({ key }) => !this.#requesting.has(key))
      .map(({ key, request_page }) =>
        this.#requestPermitsForQueuedItems(key, request_page)
      );
  }

  async #retryAfter(key: string, queued: number, delay: number): Promise<void> {
    await this.engine
      .transaction(() => {
        const current = this.store.getKey(key);
        this.store.upsertKey({
          key,
          queued: current?.queued ?? queued,
          next_request_at: Date.now() + delay,
        });
      })
      // If this best-effort write fails, the persisted request deadline still applies.
      .catch(() => undefined);
  }

  #acknowledged(
    key: string,
    response: PermitGrant | PermitSyncResult
  ): boolean {
    if (
      response.v === this.identity.v &&
      response.clientChannel === this.identity.clientChannel
    ) {
      return true;
    }

    reportFailure(
      'durability.semaphore_queue.channel_not_acknowledged',
      { key, channel: this.identity.clientChannel ?? defaultChannel },
      new SemaphoreProtocolError(
        `The holder of "${key}" did not acknowledge semaphore queue channel "${this.identity.clientChannel ?? defaultChannel}"`
      )
    );

    return false;
  }

  async #requestPermitsForQueuedItems(
    key: string,
    page: number
  ): Promise<void> {
    this.#requesting.add(key);

    try {
      const store = this.store;
      const queued = store.listItems(key, 'queued', maxDemandItemsPerKey);
      const grants = store.listGrants(key);
      const leases = store.listLeases(key);

      if (queued.length === 0) {
        await this.engine.transaction(() => {
          this.claims.refreshKey(key);
        });

        return;
      }

      const demand = new Map<string, { count: number; oldestAt: number }>();

      for (const item of queued) {
        const entry = demand.get(item.grp) ?? {
          count: 0,
          oldestAt: item.created_at,
        };

        entry.count += 1;
        entry.oldestAt = Math.min(entry.oldestAt, item.created_at);
        demand.set(item.grp, entry);
      }

      const demandPage = requestPage([...demand], page, maxDemandEntries);
      const grantPage = requestPage(grants, page, maxGrantReports);
      const leasePage = requestPage(leases, page, maxGrantReports);

      const paginated =
        demandPage.paginated || grantPage.paginated || leasePage.paginated;

      const message: PermitRequest = {
        type: 'request',
        ...this.identity,
        demand: demandPage.entries.map(([group, entry]) => ({
          group,
          ...entry,
        })),
        grants: grantPage.entries.map(grantReport),
        // Version 2 makes old holders reject named queues before allocating leases.
        leases: leasePage.entries.map(leaseReport),
      };

      // While the holder holds the request for its round, the key must not
      // look due: the alarm would find it skipped and re-arm at once, spinning
      // for the whole wait. A crash mid-request leaves it due at the deadline.
      await this.engine.transaction(() => {
        this.store.upsertKey({
          key,
          queued: queued.length,
          next_request_at: Date.now() + this.attempts.timeoutMs,
        });
      });

      let grant: PermitGrant;

      try {
        grant = await this.attempts.deadline('request', () =>
          this.server.request(key, message)
        );
      } catch (error) {
        reportFailure(
          'durability.semaphore_queue.request_failed',
          { key },
          error
        );
        await this.#retryAfter(key, queued.length, this.attempts.retryDelay(1));

        return;
      }

      if (!this.#acknowledged(key, grant)) {
        // Unclaimed grants return to the holder's pool at its grant timeout;
        // delay another request when a holder answers with a mismatched
        // version or channel instead of repeatedly reserving more capacity.
        await this.#retryAfter(key, queued.length, this.attempts.timeoutMs);

        return;
      }

      try {
        await this.engine.transaction(() => {
          this.claims.applyGrant(key, grant);

          if (paginated) {
            store.advanceRequestPage(key);
          }

          for (const { group } of message.demand) {
            this.#blocked.delete(pairKey(key, group));
          }

          for (const { group, reason } of grant.blocked) {
            this.#blocked.set(pairKey(key, group), reason);
          }
        });
      } catch (error) {
        // The grant is lost with the transaction; ask again soon rather than
        // at the request deadline, which only covers a crash.
        await this.#retryAfter(key, queued.length, this.attempts.retryDelay(1));
        throw error;
      }

      const counts = new Map<string, number>();

      for (const item of store.listItems(key, 'queued', maxDemandItemsPerKey)) {
        counts.set(item.grp, (counts.get(item.grp) ?? 0) + 1);
      }

      for (const { group, reason } of grant.blocked) {
        const count = counts.get(group) ?? 0;

        if (count <= 0) {
          continue;
        }

        this.emit({
          entityKind: 'semaphore_item',
          type: 'blocked',
          timestamp: Date.now(),
          key,
          group,
          reason,
          count,
        });
      }
    } finally {
      this.#requesting.delete(key);
    }
  }

  /** Outbox sink: one `sync` per key; a failed key keeps its entries pending. */
  async publishReports(
    entries: OutboxEntry<Report>[],
    notify: () => Promise<void>
  ): Promise<void> {
    const byKey = reportsByKey(entries);

    await Promise.all(
      [...byKey].map(async ([key, keyEntries]) => {
        const { grants, leases } = reportsForSync(keyEntries);

        let synced: PermitSyncResult;

        try {
          synced = await this.attempts.deadline('sync', () =>
            this.server.sync(key, {
              type: 'sync',
              ...this.identity,
              grants,
              leases,
            })
          );
        } catch (error) {
          reportFailure(
            'durability.semaphore_queue.sync_failed',
            { key },
            error
          );

          for (const entry of keyEntries) {
            entry.retry();
          }

          return;
        }

        if (!this.#acknowledged(key, synced)) {
          // The reports stay pending: claims stay unconfirmed and items stay
          // stored until a holder that knows the channel answers.
          for (const entry of keyEntries) {
            entry.retry();
          }

          return;
        }

        await this.engine.transaction(() => {
          this.claims.applySync(key, synced);
        });
      })
    );

    const onError = (cause: unknown) =>
      reportFailure('durability.semaphore_queue.notify_failed', {}, cause);

    this.engine.waitUntil(notify().catch(onError), onError);
  }
}
