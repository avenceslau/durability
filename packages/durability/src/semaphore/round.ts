import { grantRoom, leaseCapacity } from './capacity.ts';
import {
  applyGrantReports,
  outstanding,
  reclaimGrants,
  type GrantReclaimedEvent,
} from './grants.ts';
import {
  allocateLeases,
  applyLeaseReports,
  clientKey,
  leaseFootprint,
  type GroupPolicy,
  type LeaseCandidate,
  type LeaseEvent,
  type SemaphoreClientIdentity,
} from './leases.ts';
import type {
  GrantResult,
  LeaseGrant,
  PermitGrant,
  PermitRequest,
  SemaphoreBlockedReason,
} from './protocol.ts';
import { budgets, type LeasePolicy } from './provisioning.ts';
import type { HolderStore, GrantRow, LeaseRow } from './store.ts';

export type DurabilitySemaphoreEvent =
  | {
      entityKind: 'semaphore';
      type: 'round';
      timestamp: number;
      /** Permits asked for and handed out in this round. */
      requested: number;
      granted: number;
      usage: SemaphoreUsage;
    }
  | {
      entityKind: 'semaphore';
      type: 'blocked';
      timestamp: number;
      group: string;
      reason: SemaphoreBlockedReason;
      /** Permits that stayed queued behind the limit. */
      count: number;
    }
  | LeaseEvent
  | GrantReclaimedEvent;

export type SemaphoreUsage = {
  limit: number;
  /**
   * Permits granted and not yet released, including unclaimed grants. May
   * exceed `limit` after it was lowered: running work is never evicted.
   */
  granted: number;
  /** Live lease footprint: lease permits not yet released. */
  leased: number;
  /** Permits grants may still receive, under the provisioning mode. */
  available: number;
  groups: ReadonlyMap<string, { granted: number; limit?: number }>;
};

export type Pending = {
  request: PermitRequest;
  client: SemaphoreClientIdentity;
  resolve: (grant: PermitGrant) => void;
  reject: (cause: unknown) => void;
};

export const currentUsage = (
  grants: GrantRow[],
  leases: LeaseRow[],
  now: number
) => {
  const groups = new Map<string, { granted: number; limit?: number }>();
  let granted = 0;

  for (const grant of grants) {
    const count = outstanding(grant, now);
    granted += count;
    const group = groups.get(grant.grp) ?? { granted: 0 };
    group.granted += count;
    groups.set(grant.grp, group);
  }

  let leased = 0;

  for (const lease of leases) {
    leased += leaseFootprint(lease);
  }

  return { granted, leased, groups };
};

type Allocation = {
  grants: PermitGrant['grants'];
  blocked: PermitGrant['blocked'];
  grantResults: GrantResult[];
  leases: LeaseGrant[];
};

export type RoundResult = {
  allocations: Map<Pending, Allocation>;
  usage: SemaphoreUsage;
  requested: number;
  granted: number;
  reclaimed: GrantReclaimedEvent[];
  leaseEvents: LeaseEvent[];
  /** Lease demand went unserved, or grants were blocked by lease footprint. */
  contended: boolean;
  leasingDisabledAndStorageEmpty: boolean;
};

/** Permits left queued per (group, reason) across one round's allocations. */
export const blockedCounts = (
  allocations: ReadonlyMap<Pending, Allocation>
): Array<[string, SemaphoreBlockedReason, number]> => {
  const counts = new Map<string, number>();

  for (const [entry, allocation] of allocations) {
    const given = new Map<string, number>();

    for (const grant of allocation.grants) {
      given.set(grant.group, (given.get(grant.group) ?? 0) + grant.permits);
    }

    for (const { group, reason } of allocation.blocked) {
      const demanded = entry.request.demand.find(
        (demand) => demand.group === group
      );

      const count = (demanded?.count ?? 0) - (given.get(group) ?? 0);
      const key = JSON.stringify([group, reason]);
      counts.set(key, (counts.get(key) ?? 0) + count);
    }
  }

  return [...counts].map(([key, count]) => {
    // SAFETY: every key was built above by JSON.stringify([group, reason]).
    const [group, reason] = JSON.parse(key) as [string, SemaphoreBlockedReason];

    return [group, reason, count];
  });
};

export const allocate = (
  store: HolderStore,
  pending: Pending[],
  input: {
    leasePolicy: LeasePolicy | null;
    storedLeases: () => LeaseRow[];
    grantTimeoutMs: number;
    limit: number;
    policies: ReadonlyMap<string, GroupPolicy>;
    now: number;
  }
): RoundResult => {
  const { leasePolicy, grantTimeoutMs, limit, policies, now } = input;
  const allocations = new Map<Pending, Allocation>();
  let unknownDebt = 0;
  const drawn = new Map<string, number>();

  for (const entry of pending) {
    const grantResults = applyGrantReports(
      store,
      entry.client,
      entry.request.grants,
      now
    );

    const leases: LeaseGrant[] = [];

    if (entry.request.leases?.length) {
      const outcome = applyLeaseReports(
        store,
        leasePolicy,
        entry.client,
        entry.request.leases,
        now
      );

      leases.push(...outcome.echoes);
      unknownDebt += outcome.unknownDebt;

      for (const [leaseId, count] of outcome.drawn) {
        drawn.set(leaseId, count);
      }
    }

    allocations.set(entry, { grants: [], blocked: [], grantResults, leases });
  }

  const used = new Map<string, number>();
  let total = 0;
  const reclaimed = reclaimGrants(store, now);

  for (const grant of reclaimed.grants) {
    const count = outstanding(grant, now);
    total += count;
    used.set(grant.grp, (used.get(grant.grp) ?? 0) + count);
  }

  const budget = budgets(leasePolicy, limit);

  let leased = 0;
  // A group's limit counts its live lease footprint in every mode, retired
  // leases included until their clients confirm. Kept apart from `used`,
  // which the lease pass reads as grants only.
  const leasedByGroup = new Map<string, number>();

  const storedLeases = input.storedLeases();

  for (const lease of storedLeases) {
    const footprint = leaseFootprint(lease);
    leased += footprint;
    leasedByGroup.set(
      lease.grp,
      (leasedByGroup.get(lease.grp) ?? 0) + footprint
    );
  }

  let remaining = grantRoom(budget, total, leased + unknownDebt);

  const demands = pending
    .flatMap((entry) =>
      entry.request.demand.map((demand) => ({ entry, ...demand }))
    )
    .sort(
      (left, right) =>
        left.oldestAt - right.oldestAt ||
        left.entry.client.clientId.localeCompare(right.entry.client.clientId) ||
        left.entry.client.clientChannel.localeCompare(
          right.entry.client.clientChannel
        )
    );

  let requested = 0;
  let granted = 0;
  let poolBlocked = false;

  for (const demand of demands) {
    requested += demand.count;
    const allocation = allocations.get(demand.entry)!;
    const policy = policies.get(demand.group) ?? {};

    if (policy.blocked) {
      allocation.blocked.push({
        group: demand.group,
        reason: policy.blocked,
      });
      continue;
    }

    const groupUsed = used.get(demand.group) ?? 0;

    const groupRemaining =
      policy.limit === undefined
        ? Infinity
        : policy.limit - groupUsed - (leasedByGroup.get(demand.group) ?? 0);

    const give = Math.max(0, Math.min(demand.count, groupRemaining, remaining));

    if (give > 0) {
      const grant: GrantRow = {
        grant_id: crypto.randomUUID(),
        client_id: demand.entry.client.clientId,
        client_channel: demand.entry.client.clientChannel,
        grp: demand.group,
        permits: give,
        claimed: 0,
        released: 0,
        created_at: now,
        expires_at: now + grantTimeoutMs,
      };

      store.insert(grant);
      allocation.grants.push({
        grantId: grant.grant_id,
        group: demand.group,
        permits: give,
      });
      remaining -= give;
      used.set(demand.group, groupUsed + give);
      granted += give;
    }

    if (give < demand.count) {
      // The group gate is checked first so attribution names the tighter one.
      const reason = groupRemaining - give <= 0 ? 'group_limit' : 'limit';
      poolBlocked ||= reason === 'limit';
      allocation.blocked.push({ group: demand.group, reason });
    }
  }

  let leaseEvents: LeaseEvent[] = [];
  let contended = false;

  if (leasePolicy !== null) {
    const candidates: LeaseCandidate[] = pending.flatMap((entry) =>
      entry.request.leases === undefined
        ? []
        : entry.request.demand.map((demand) => ({
            ...entry.client,
            group: demand.group,
            oldestAt: demand.oldestAt,
          }))
    );

    const leaseBudget = leaseCapacity(budget, total + granted);

    const outcome = allocateLeases(store, leasePolicy, {
      budget: leaseBudget,
      unknownDebt,
      drawn,
      candidates,
      policies,
      groupUsed: used,
      now,
    });

    leased = outcome.footprint;
    leaseEvents = outcome.events;
    contended =
      outcome.unserved ||
      (poolBlocked && (budget.shared || leased > budget.leases));

    for (const [entry, allocation] of allocations) {
      // One echo per lease; the allocator's view (e.g. retired) supersedes the report's.
      const byLease = new Map(
        [
          ...allocation.leases,
          ...(outcome.grants.get(
            clientKey(entry.client.clientId, entry.client.clientChannel)
          ) ?? []),
        ].map((lease) => [lease.leaseId, lease] as const)
      );

      allocation.leases = [...byLease.values()];
    }

    remaining = grantRoom(budget, total + granted, leased + unknownDebt);
  }

  const groups = new Map(
    [...used].map(([group, count]) => {
      const policy = policies.get(group);

      return [
        group,
        policy?.limit === undefined
          ? { granted: count }
          : { granted: count, limit: policy.limit },
      ];
    })
  );

  return {
    allocations,
    requested,
    granted,
    reclaimed: reclaimed.events,
    leaseEvents,
    contended,
    leasingDisabledAndStorageEmpty:
      leasePolicy === null && storedLeases.length === 0,
    usage: {
      limit,
      granted: total + granted,
      leased,
      available: remaining,
      groups,
    },
  };
};
