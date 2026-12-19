let allocated = 0;
let cursor = 0;
let generation = [0, 0];
let settled = [false, false];
let pending = [false, false];
let expired = [false, false];
let revokedThrough = [0, 0];
let invalidSettlement = false;

export function allocate() {
  if (allocated < 2) {
    generation[allocated] = 1;
    allocated++;
  }
}

export function expire(offset: 0 | 1) {
  if (offset < allocated && !settled[offset] && !pending[offset]) {
    expired[offset] = true;
  }
}

export function reclaim() {
  for (let offset = 0; offset < allocated; offset++) {
    if (pending[offset] || expired[offset]) {
      if (generation[offset] === 1) {
        revokedThrough[offset] = 1;
        generation[offset] = 2;
        pending[offset] = false;
        expired[offset] = false;
      }

      return;
    }
  }
}

export function settle(offset: 0 | 1, batch: 1 | 2, ack: boolean) {
  if (generation[offset] !== batch || pending[offset] || settled[offset]) {
    return;
  }

  if (batch <= revokedThrough[offset]! || batch > generation[offset]!) {
    invalidSettlement = true;
  }

  revokedThrough[offset] = batch;
  expired[offset] = false;
  pending[offset] = !ack;
  settled[offset] = ack;

  while (cursor < allocated && settled[cursor]) {
    cursor++;
  }
}

export function fenced() {
  return !invalidSettlement;
}

export function contiguousCommit() {
  const expected = settled[0] ? (settled[1] ? 2 : 1) : 0;

  return cursor === expected && cursor <= allocated;
}
