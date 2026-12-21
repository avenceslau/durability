import { grantRoom, leaseCapacity } from '../../src/semaphore/capacity.ts';

type Count = 0 | 1 | 2 | 3;

let grants = 0;
let leases = 0;
let phase = 'start';
let ceiling = 0;
let previouslyHeld = 0;
let requested = 0;
let newGrants = 0;
let newLeases = 0;
let grantLimit = 0;
let leaseLimit = 0;

// The holder has applied releases and reclaimed unclaimed grants. An earlier
// configuration may have allowed more work than the next round permits.
export function outstanding(granted: Count, leased: Count) {
  if (phase !== 'start') {
    return;
  }

  grants = granted;
  leases = leased;
  previouslyHeld = grants + leases;
  phase = 'ready';
}

// A split covers both under and over provisioning after resolving the reserve
// or extra. A shared budget is strict and has one limit for both passes.
export function allocate(
  shared: boolean,
  grantCap: Count,
  leaseCap: Count,
  demand: 1 | 2 | 3
) {
  if (phase !== 'ready' || (shared && grantCap !== leaseCap)) {
    return;
  }

  const budget = { grants: grantCap, leases: leaseCap, shared };
  ceiling = shared ? grantCap : grantCap + leaseCap;
  requested = demand;
  grantLimit = grantCap;
  leaseLimit = leaseCap;
  newGrants = Math.min(demand, grantRoom(budget, grants, leases));
  grants += newGrants;

  // Lease allocation may fill the entire remaining reserve, even for one client.
  newLeases = Math.max(0, leaseCapacity(budget, grants) - leases);
  leases += newLeases;
  phase = 'allocated';
}

export function noAdditionalExcess() {
  return (
    phase !== 'allocated' ||
    grants + leases <= Math.max(ceiling, previouslyHeld)
  );
}

// With eligible demand and no group constraints, refusing everything is not a fix.
export function usesAvailableRoom() {
  const grantPassFull =
    grants >= grantLimit || grants + leases - newLeases >= ceiling;

  const leasePassFull = leases >= leaseLimit || grants + leases >= ceiling;

  return (
    phase !== 'allocated' ||
    ((newGrants === requested || grantPassFull) && leasePassFull)
  );
}

export function respectsPartitions() {
  return (
    phase !== 'allocated' ||
    ((newGrants === 0 || grants <= grantLimit) &&
      (newLeases === 0 || leases <= leaseLimit))
  );
}
