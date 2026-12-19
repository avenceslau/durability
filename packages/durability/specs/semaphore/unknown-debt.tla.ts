import { grantRoom, leaseCapacity } from '../../src/semaphore/capacity.ts';

let phase = 'ready';
let debt = 0;
let grants = 0;
let leases = 0;
let ceiling = 0;
let requested = 0;

export function round(
  strict: boolean,
  drawn: 0 | 1 | 2 | 3,
  released: 0 | 1,
  demand: 1 | 2
) {
  if (phase !== 'ready') {
    return;
  }

  const budget = { grants: 2, leases: 2, shared: strict };
  ceiling = strict ? 2 : 4;
  debt = Math.min(2, Math.max(0, drawn - released));
  requested = demand;
  grants = Math.min(demand, grantRoom(budget, 0, debt));
  leases = Math.max(0, leaseCapacity(budget, grants) - debt);
  phase = 'allocated';
}

export function withoutAnotherReport() {
  if (phase !== 'allocated') {
    return;
  }

  const budget = { grants: 2, leases: 2, shared: ceiling === 2 };
  grants += grantRoom(budget, grants, leases);
  phase = 'nextRound';
}

export function onlyOutstandingPermitsRemainCharged() {
  return phase !== 'nextRound' || grants === Math.min(2, ceiling - leases);
}

export function chargedExactlyOnce() {
  return (
    phase !== 'allocated' ||
    (grants === Math.min(requested, ceiling - debt) &&
      grants + leases + debt === Math.min(ceiling, requested + 2))
  );
}
