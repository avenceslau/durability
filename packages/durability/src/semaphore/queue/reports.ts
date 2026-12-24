import {
  stageWithin,
  type DurabilityOutbox,
  type OutboxEntry,
} from '../../outbox/index.ts';
import { defaultChannel, type Engine } from '../../scheduler/index.ts';
import type { GrantReport, LeaseReport } from '../protocol.ts';
import type { QueueGrantRow, QueueLeaseRow } from './store.ts';

export type Report =
  | { kind: 'grant'; claimed: number; released: number }
  | { kind: 'lease'; drawn: number; released: number; retired?: boolean };

/**
 * The internal outbox channel carrying a queue's reports. The default queue
 * keeps the name earlier versions staged reports under; a named queue's is a
 * JSON tuple, so no user string can make two queues share one.
 */
export const outboxChannelFor = (channel: string): string =>
  channel === defaultChannel
    ? 'durability.semaphore-queue'
    : JSON.stringify(['durability.semaphore-queue', channel]);

export const pairKey = (key: string, second: string): string =>
  JSON.stringify([key, second]);

// SAFETY: callers pass only outbox keys this queue staged, all built by pairKey.
const parsePairKey = (encodedKey: string): [string, string] =>
  JSON.parse(encodedKey) as [string, string];

export const grantReport = (grant: QueueGrantRow): GrantReport => ({
  grantId: grant.grant_id,
  claimed: grant.claimed,
  released: grant.released,
});

// A lease stops drawing by moving its expiry to now, whoever retired it.
export const retiredLocally = (lease: QueueLeaseRow, now: number): boolean =>
  lease.expires_at <= now;

export const leaseReport = (lease: QueueLeaseRow): LeaseReport => {
  const report: LeaseReport = {
    leaseId: lease.lease_id,
    drawn: lease.drawn,
    released: lease.released,
  };

  if (retiredLocally(lease, Date.now())) {
    report.retired = true;
  }

  return report;
};

export class QueueReports {
  constructor(
    private readonly engine: Pick<Engine, 'sql'>,
    private readonly outbox: DurabilityOutbox<Report>
  ) {}

  stageGrant(grant: QueueGrantRow): void {
    stageWithin(
      this.outbox,
      this.engine.sql,
      pairKey(grant.key, `grant:${grant.grant_id}`),
      { kind: 'grant', claimed: grant.claimed, released: grant.released }
    );
  }

  stageLease(lease: QueueLeaseRow): void {
    const report: Extract<Report, { kind: 'lease' }> = {
      kind: 'lease',
      drawn: lease.drawn,
      released: lease.released,
    };

    if (retiredLocally(lease, Date.now())) {
      report.retired = true;
    }

    stageWithin(
      this.outbox,
      this.engine.sql,
      pairKey(lease.key, `lease:${lease.lease_id}`),
      report
    );
  }
}

export const reportsByKey = (entries: OutboxEntry<Report>[]) => {
  const byKey = new Map<string, OutboxEntry<Report>[]>();

  for (const entry of entries) {
    const [key] = parsePairKey(entry.key);
    byKey.set(key, [...(byKey.get(key) ?? []), entry]);
  }

  return byKey;
};

export const reportsForSync = (entries: OutboxEntry<Report>[]) => {
  const grants: GrantReport[] = [];
  const leases: LeaseReport[] = [];

  for (const entry of entries) {
    const id = parsePairKey(entry.key)[1].slice(entry.value.kind.length + 1);

    if (entry.value.kind === 'grant') {
      grants.push({
        grantId: id,
        claimed: entry.value.claimed,
        released: entry.value.released,
      });
      continue;
    }

    const report: LeaseReport = {
      leaseId: id,
      drawn: entry.value.drawn,
      released: entry.value.released,
    };

    if (entry.value.retired) {
      report.retired = true;
    }

    leases.push(report);
  }

  return { grants, leases };
};
