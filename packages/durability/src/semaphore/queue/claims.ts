import type { Engine } from '../../scheduler/index.ts';
import type {
  GrantResult,
  PermitGrant,
  PermitSyncResult,
} from '../protocol.ts';
import { retiredLocally, type QueueReports } from './reports.ts';
import type { QueueGrantRow, QueueLeaseRow, QueueStore } from './store.ts';

const minRenewalDelayMs = 1_000;
const maxRenewalsPerPass = 100;

export const maxDemandItemsPerKey = 200;

/**
 * The holder sweeps a lease at its expiry by its own clock; stopping local
 * draws this long before it bounds the window a skewed clock could open.
 */
const leaseDrawMarginMs = 30_000;

/**
 * Renews at half the lifetime the holder last gave the lease. The holder
 * sweeps a lease nobody reports, and a lease with permits in use must not be
 * swept while its work runs: the holder would lease those permits again.
 */
const renewal = (
  now: number,
  expiresAt: number
): Pick<QueueLeaseRow, 'renew_at' | 'renew_ms'> => {
  const renewMs = Math.max(
    minRenewalDelayMs,
    Math.floor((expiresAt - now) / 2)
  );

  return { renew_at: now + renewMs, renew_ms: renewMs };
};

const withinDrawMargin = (expiresAt: number, now: number): boolean =>
  expiresAt - leaseDrawMarginMs <= now;

const drawable = (lease: QueueLeaseRow, now: number): boolean =>
  lease.drawn < lease.permits && !withinDrawMargin(lease.expires_at, now);

export class QueueClaims {
  constructor(
    private readonly engine: Pick<Engine, 'transaction'>,
    private readonly store: QueueStore,
    private readonly reports: QueueReports
  ) {}

  applyGrant(
    key: string,
    grant: PermitGrant,
    shouldAdvancePage: boolean
  ): void {
    for (const given of grant.grants) {
      this.store.insertGrant({
        grant_id: given.grantId,
        key,
        grp: given.group,
        permits: given.permits,
        claimed: 0,
        confirmed: 0,
        admitted: 0,
        released: 0,
        created_at: Date.now(),
      });
    }

    this.#applyLeaseGrants(key, grant);
    this.claimLocally(key);
    this.#applyResults(key, grant.grantResults);

    if (grant.contended) {
      this.#returnIdleLeases(key);
    }

    this.refreshKey(key, grant.nextRequestAt, shouldAdvancePage);
  }

  applySync(key: string, synced: PermitSyncResult): void {
    this.#applyResults(key, synced.grantResults);
    this.#applyLeaseGrants(key, synced);

    if (synced.contended) {
      this.#returnIdleLeases(key);
    }

    this.refreshKey(key);
  }

  /**
   * Counts queued items against grants with unclaimed permits, oldest first,
   * and stages the new claim counts for the holder.
   */
  claimLocally(key: string): void {
    const store = this.store;

    const grants = store
      .listGrants(key)
      .filter((grant) => grant.claimed < grant.permits);

    if (grants.length === 0) {
      this.#drawLeases(key);

      return;
    }

    const queued = store.listItems(key, 'queued', maxDemandItemsPerKey);
    const touched = new Map<string, QueueGrantRow>();

    for (const item of queued) {
      const grant = grants.find(
        (candidate) =>
          candidate.grp === item.grp && candidate.claimed < candidate.permits
      );

      if (!grant) {
        continue;
      }

      grant.claimed += 1;
      touched.set(grant.grant_id, grant);
      store.updateItem({
        ...item,
        status: 'claiming',
        grant_id: grant.grant_id,
      });
    }

    for (const grant of touched.values()) {
      store.updateGrant(grant);
      this.reports.stageGrant(grant);
    }

    this.#drawLeases(key);
  }

  /**
   * Admits queued items against leases with undrawn permits, oldest first,
   * with no round trip. A drawn permit is one-shot: releasing the item frees
   * footprint at the holder but never makes the permit drawable again.
   */
  #drawLeases(key: string): void {
    const store = this.store;
    const now = Date.now();

    const leases = store
      .listLeases(key)
      .filter((lease) => drawable(lease, now));

    if (leases.length === 0) {
      return;
    }

    const queued = store.listItems(key, 'queued', maxDemandItemsPerKey);
    const touched = new Map<string, QueueLeaseRow>();

    for (const item of queued) {
      const lease = leases.find(
        (candidate) => candidate.grp === item.grp && drawable(candidate, now)
      );

      if (!lease) {
        continue;
      }

      lease.drawn += 1;
      touched.set(lease.lease_id, lease);
      store.updateItem({
        ...item,
        status: 'admitted',
        lease_id: lease.lease_id,
        admitted_at: now,
        notified: 0,
        attempt: 0,
        next_attempt_at: now,
      });
    }

    for (const lease of touched.values()) {
      store.updateLease(lease);
      this.reports.stageLease(lease);
    }
  }

  /**
   * Returns the undrawn permits of leases in groups with nothing queued, so a
   * contended holder can lease them to waiting clients. Draws stop before the
   * report is staged, so the holder never frees a permit this client can use.
   */
  #returnIdleLeases(key: string): void {
    const store = this.store;
    const now = Date.now();

    const waiting = new Set(
      store
        .listItems(key, 'queued', maxDemandItemsPerKey)
        .map((item) => item.grp)
    );

    for (const lease of store.listLeases(key)) {
      if (
        retiredLocally(lease, now) ||
        lease.drawn >= lease.permits ||
        waiting.has(lease.grp)
      ) {
        continue;
      }

      const returned = { ...lease, permits: lease.drawn, expires_at: now };
      store.updateLease(returned);
      this.reports.stageLease(returned);
    }
  }

  #applyLeaseGrants(
    key: string,
    response: PermitGrant | PermitSyncResult
  ): void {
    const store = this.store;
    const now = Date.now();

    for (const grant of response.leases ?? []) {
      const lease = store.getLease(grant.leaseId);
      const stop = withinDrawMargin(grant.expiresAt, now);

      if (!lease) {
        // Syncs only echo reports; they cannot introduce a new lease.
        if (response.type === 'synced' || grant.permits === 0) {
          continue;
        }

        const received: QueueLeaseRow = {
          lease_id: grant.leaseId,
          key,
          grp: grant.group,
          permits: stop ? 0 : grant.permits,
          drawn: 0,
          released: 0,
          created_at: now,
          expires_at: stop ? now : grant.expiresAt,
          ...renewal(now, grant.expiresAt),
          confirmed: 0,
        };

        store.insertLease(received);

        if (stop) {
          this.reports.stageLease(received);
        }

        continue;
      }

      if (retiredLocally(lease, now)) {
        if (
          grant.expiresAt <= now &&
          grant.permits <= lease.released &&
          !lease.confirmed
        ) {
          store.updateLease({ ...lease, confirmed: 1 });
        }

        continue;
      }

      if (stop) {
        const retired = { ...lease, permits: lease.drawn, expires_at: now };
        store.updateLease(retired);
        this.reports.stageLease(retired);
        continue;
      }

      store.updateLease({
        ...lease,
        expires_at: grant.expiresAt,
        ...renewal(now, grant.expiresAt),
      });
    }
  }

  /**
   * Reports leases with permits in use before the holder retires them, and
   * stopped leases until the holder settles them.
   */
  async renewLeases(now: number): Promise<void> {
    // An idle run must not write: every transaction reconciles the alarm.
    if (this.store.listRenewalsDue(now, 1).length === 0) {
      return;
    }

    await this.engine.transaction(() => {
      for (const lease of this.store.listRenewalsDue(now, maxRenewalsPerPass)) {
        this.store.updateLease({ ...lease, renew_at: now + lease.renew_ms });
        this.reports.stageLease(lease);
      }
    });
  }

  /**
   * Applies the holder's confirmations: newly confirmed claims admit the
   * oldest claiming items; clamped or forgotten grants return their
   * unconfirmed items to the queue. Progress is tracked on the grant row, so
   * released (deleted) items never shift which claims count as confirmed.
   */
  #applyResults(key: string, grantResults: GrantResult[]): void {
    const store = this.store;
    const now = Date.now();

    for (const result of grantResults) {
      const grant = store.getGrant(result.grantId);

      if (!grant || grant.key !== key) {
        continue;
      }

      const claiming = store
        .listItemsByGrant(grant.grant_id)
        .filter((item) => item.status === 'claiming');

      const confirmed =
        result.status === 'not_found'
          ? grant.admitted
          : Math.max(grant.confirmed, result.claimed);

      const admitNow = claiming.slice(
        0,
        Math.max(0, confirmed - grant.admitted)
      );

      for (const item of admitNow) {
        store.updateItem({
          ...item,
          status: 'admitted',
          admitted_at: now,
          notified: 0,
          attempt: 0,
          next_attempt_at: now,
        });
      }

      let updated: QueueGrantRow = {
        ...grant,
        confirmed,
        admitted: grant.admitted + admitNow.length,
      };

      if (result.status !== 'ok') {
        // The holder reclaimed (or forgot) what was not confirmed: those items
        // queue again, and the grant shrinks to what was actually admitted.
        for (const item of claiming.slice(admitNow.length)) {
          store.updateItem({ ...item, status: 'queued', grant_id: null });
        }

        updated = {
          ...updated,
          permits: updated.admitted,
          claimed: updated.admitted,
          confirmed: updated.admitted,
        };
      }

      if (
        updated.released >= updated.permits &&
        updated.confirmed >= updated.permits
      ) {
        store.removeGrant(grant.grant_id);
      } else {
        store.updateGrant(updated);
      }
    }
  }

  /**
   * Recomputes the key's queued count and remembers the holder's pacing even
   * while nothing is queued, so requeued items wait for `nextRequestAt`.
   */
  refreshKey(
    key: string,
    nextRequestAt?: number,
    shouldAdvancePage = false
  ): void {
    const store = this.store;
    const queued = store.listItems(key, 'queued', maxDemandItemsPerKey);
    const current = store.getKey(key);

    if (queued.length === 0 && !current && nextRequestAt === undefined) {
      return;
    }

    store.upsertKey(
      {
        key,
        queued: queued.length,
        next_request_at:
          nextRequestAt ?? current?.next_request_at ?? Date.now(),
      },
      shouldAdvancePage
    );
  }
}
