import { assertPositiveInteger } from '../shared/policy.ts';
import { isNumber } from '../shared/predicates.ts';
import type { PermitBudget } from './capacity.ts';

/**
 * Where lease capacity comes from.
 *
 * - `over`: leases draw from a separate budget above the limit, so the
 *   ceiling is `limit + extra` (the original gatekeeper behaviour).
 * - `under`: reserve part of the limit for leases, leaving at least one
 *   grant permit when the limit is positive. Outstanding permits still count.
 * - `strict`: grants and live lease footprint share the limit, grants first.
 */
export type SemaphoreProvisioning =
  | { mode: 'strict' }
  | { mode: 'under'; reserve: number | { ratio: number } }
  | { mode: 'over'; extra: number | { ratio: number } };

export type SemaphoreLeaseOptions = {
  provisioning: SemaphoreProvisioning;
  /** Permits per lease. Defaults to 64. */
  permitsPerLease?: number;
  /** Unreported leases retire after this time. Queues need over 30 seconds to draw. Defaults to 30 minutes. */
  ttlMs?: number;
  /** Groups that may receive new leases in one round, oldest demand first. Defaults to 100. */
  maxGroups?: number;
  /** Clients per group that may receive new leases in one round. Defaults to 100. */
  maxClientsPerGroup?: number;
  /**
   * Groups with a `groupLimit`: `exclude` them from leases (exact steady
   * state only, as gatekeeper does) or lease `withinGroupLimit`. Defaults to
   * `exclude`.
   */
  limitedGroups?: 'exclude' | 'withinGroupLimit';
};

export type LeasePolicy = Required<SemaphoreLeaseOptions>;

const defaultPermitsPerLease = 64;
const defaultLeaseTtlMs = 30 * 60_000;
const defaultMaxGroups = 100;
const defaultMaxClientsPerGroup = 100;
const maxDelayMs = 2 ** 31 - 1;

export const resolveLeasePolicy = (
  options: SemaphoreLeaseOptions
): LeasePolicy => {
  const policy: LeasePolicy = {
    provisioning: options.provisioning,
    permitsPerLease: options.permitsPerLease ?? defaultPermitsPerLease,
    ttlMs: options.ttlMs ?? defaultLeaseTtlMs,
    maxGroups: options.maxGroups ?? defaultMaxGroups,
    maxClientsPerGroup: options.maxClientsPerGroup ?? defaultMaxClientsPerGroup,
    limitedGroups: options.limitedGroups ?? 'exclude',
  };

  for (const name of [
    'permitsPerLease',
    'ttlMs',
    'maxGroups',
    'maxClientsPerGroup',
  ] as const) {
    assertPositiveInteger(`leases.${name}`, policy[name]);
  }

  if (policy.ttlMs > maxDelayMs) {
    throw new RangeError(`leases.ttlMs must be at most ${maxDelayMs}`);
  }

  const amount =
    policy.provisioning.mode === 'under'
      ? policy.provisioning.reserve
      : policy.provisioning.mode === 'over'
        ? policy.provisioning.extra
        : undefined;

  if (amount !== undefined) {
    const permitsOrRatio = isNumber(amount) ? amount : amount.ratio;

    if (isNumber(amount) && !Number.isSafeInteger(amount)) {
      throw new RangeError('absolute lease amounts must be safe integers');
    }

    if (!Number.isFinite(permitsOrRatio) || permitsOrRatio < 0) {
      throw new RangeError('lease provisioning amounts must be non-negative');
    }
  }

  return policy;
};

const scaled = (amount: number | { ratio: number }, limit: number): number => {
  const count = isNumber(amount) ? amount : Math.floor(limit * amount.ratio);

  if (!Number.isSafeInteger(count) || count < 0) {
    throw new RangeError('lease capacity must be a non-negative safe integer');
  }

  return count;
};

export const budgets = (
  policy: LeasePolicy | null,
  limit: number
): PermitBudget => {
  if (policy === null) {
    return { grants: limit, leases: 0, shared: false };
  }

  const { provisioning } = policy;

  if (provisioning.mode === 'over') {
    const extra = scaled(provisioning.extra, limit);

    if (!Number.isSafeInteger(limit + extra)) {
      throw new RangeError('limit plus extra must be a safe integer');
    }

    return {
      grants: limit,
      leases: extra,
      shared: false,
    };
  }

  if (provisioning.mode === 'under') {
    // The reserve never takes the last permit: groups excluded from leases and
    // clients without lease support would otherwise never be admitted.
    const reserve = Math.min(
      Math.max(0, limit - 1),
      scaled(provisioning.reserve, limit)
    );

    return { grants: limit - reserve, leases: reserve, shared: false };
  }

  return { grants: limit, leases: limit, shared: true };
};
