import { TLA } from 'tla';

import { grantRoom } from '../../src/semaphore/capacity.ts';

let phase = 'enabled';
let charged = 2;
let running = 0;
let grants = 0;
let sameGroup = false;
let requested = false;
let expectedGrants = 0;

export function disable(drawn: 0 | 1 | 2) {
  if (phase !== 'enabled') {
    return;
  }

  running = drawn;
  phase = 'disabled';
}

export function request(inLeaseGroup: boolean) {
  if (phase === 'enabled' || requested) {
    return;
  }

  sameGroup = inLeaseGroup;
  expectedGrants = Math.min(2, (sameGroup ? 2 : 3) - charged);
  const budget = { grants: 3, leases: 0, shared: false };
  const room = grantRoom(budget, 0, charged);
  const groupRoom = sameGroup ? 2 - charged : 2;
  grants = Math.min(2, room, groupRoom);
  requested = true;
}

export function report() {
  if (phase === 'disabled') {
    phase = 'retired';
  } else if (phase === 'retired') {
    charged = running;
    phase = 'confirmed';
  } else if (phase === 'released') {
    charged = 0;
    phase = 'settled';
  }
}

export function finish() {
  if (phase === 'confirmed') {
    running = 0;
    phase = 'released';
  }
}

export function preservesFootprint() {
  const awaitingConfirmation = phase === 'disabled' || phase === 'retired';

  return (
    grants === expectedGrants &&
    charged >= running &&
    (phase !== 'confirmed' || charged === running) &&
    (!awaitingConfirmation || charged === 2) &&
    grants + charged <= 3 &&
    (!sameGroup || grants + charged <= 2)
  );
}

export const releasesAfterSettlement = TLA.eventually(
  () => phase === 'settled' && charged === 0
);

TLA.fair(disable, report, finish);
