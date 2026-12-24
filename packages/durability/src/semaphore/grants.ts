import { ownedBy, type SemaphoreClientIdentity } from './leases.ts';
import type { GrantReport, GrantResult } from './protocol.ts';
import type { GrantRow, HolderStore } from './store.ts';

export type GrantReclaimedEvent = {
  entityKind: 'semaphore';
  type: 'grant_reclaimed';
  timestamp: number;
  grantId: string;
  clientId: string;
  clientChannel?: string;
  group: string;
  /** Unclaimed permits returned to the pool. */
  permits: number;
};

type Reclaimed = { grants: GrantRow[]; events: GrantReclaimedEvent[] };

/** Unclaimed permits are reclaimed once the claim window passes. */
const effectivePermits = (grant: GrantRow, now: number): number =>
  now >= grant.expires_at ? grant.claimed : grant.permits;

export const outstanding = (grant: GrantRow, now: number): number =>
  Math.max(0, effectivePermits(grant, now) - grant.released);

/**
 * Applies cumulative claim/release reports. Counts only move forward and
 * are clamped to what the grant can honor, so replays are harmless.
 */
export const applyGrantReports = (
  store: HolderStore,
  client: SemaphoreClientIdentity,
  reports: GrantReport[],
  now: number
): GrantResult[] => {
  const grantResults: GrantResult[] = [];

  for (const report of reports) {
    const grant = store.get(report.grantId);

    if (!grant || !ownedBy(grant, client)) {
      grantResults.push({
        grantId: report.grantId,
        claimed: 0,
        status: 'not_found',
      });
      continue;
    }

    const expired = now >= grant.expires_at;
    const permits = effectivePermits(grant, now);

    const claimed = Math.max(grant.claimed, Math.min(report.claimed, permits));

    const released = Math.max(
      grant.released,
      Math.min(report.released, claimed)
    );

    const updated: GrantRow = { ...grant, permits, claimed, released };

    if (released >= permits) {
      store.remove(grant.grant_id);
    } else {
      store.update(updated);
    }

    grantResults.push({
      grantId: grant.grant_id,
      claimed,
      status: expired && report.claimed > claimed ? 'expired' : 'ok',
    });
  }

  return grantResults;
};

/**
 * Returns every grant after reclaiming unclaimed permits past their window.
 * Events are returned, not emitted: the caller emits them after commit.
 */
export const reclaimGrants = (store: HolderStore, now: number): Reclaimed => {
  const kept: GrantRow[] = [];
  const events: GrantReclaimedEvent[] = [];

  for (const grant of store.list()) {
    if (now < grant.expires_at || grant.claimed >= grant.permits) {
      kept.push(grant);
      continue;
    }

    const updated: GrantRow = { ...grant, permits: grant.claimed };

    if (updated.released >= updated.permits) {
      store.remove(grant.grant_id);
    } else {
      store.update(updated);
      kept.push(updated);
    }

    events.push({
      entityKind: 'semaphore',
      type: 'grant_reclaimed',
      timestamp: now,
      grantId: grant.grant_id,
      clientId: grant.client_id,
      clientChannel: grant.client_channel,
      group: grant.grp,
      permits: grant.permits - grant.claimed,
    });
  }

  return { grants: kept, events };
};
