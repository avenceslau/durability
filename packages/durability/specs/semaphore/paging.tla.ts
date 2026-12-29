import { TLA } from 'tla';

let page = 0;
let phase = 'ready';
let groups = 0;
let grants = 0;
let leases = 0;
let coveredGroups = 0;
let coveredGrants = 0;
let coveredLeases = 0;
let bounded = true;
let retried = false;

export function enqueue(
  batch: 'boundary' | 'overflow' | 'mixed',
  start: 0 | 1
) {
  if (phase !== 'ready') {
    return;
  }

  page = start;
  groups = batch === 'boundary' ? 100 : batch === 'overflow' ? 101 : 200;
  grants = batch === 'boundary' ? 200 : batch === 'overflow' ? 201 : 401;
  leases = batch === 'mixed' ? 601 : grants;
  phase = 'due';
}

function requestPage(count: number, limit: number) {
  const start = (page % Math.ceil(count / limit)) * limit;
  const length = Math.min(limit, count - start);

  return { start, length };
}

export function failedRequest() {
  if (phase === 'due' && !retried) {
    retried = true;
    phase = 'backoff';
  }
}

export function retry() {
  if (phase === 'backoff') {
    phase = 'due';
  }
}

// A fixed blocked window keeps entries in place. Count only contiguous coverage.
export function acknowledgedRound() {
  if (phase !== 'due') {
    return;
  }

  const demand = requestPage(groups, 100);
  const grant = requestPage(grants, 200);
  const lease = requestPage(leases, 200);
  bounded = demand.length <= 100 && grant.length <= 200 && lease.length <= 200;

  if (demand.start === coveredGroups) {
    coveredGroups += demand.length;
  }

  if (grant.start === coveredGrants) {
    coveredGrants += grant.length;
  }

  if (lease.start === coveredLeases) {
    coveredLeases += lease.length;
  }

  // The page counts divide 12, so this preserves every future offset.
  page = (page + 1) % 12;

  if (
    coveredGroups === groups &&
    coveredGrants === grants &&
    coveredLeases === leases
  ) {
    phase = 'covered';
  }
}

export function requestsFitProtocol() {
  return bounded;
}

export const everyEntrySent = TLA.eventually(() => phase === 'covered');

TLA.fair(enqueue, retry, acknowledgedRound);
