const rangeCount = 2;
const replacementGeneration = 2;

let allocated = 0;
let cursor = 0;
let generation = [0, 0];
let settled = [false, false];
let pending = [false, false];
let expired = [false, false];
let revokedThrough = [0, 0];
let acceptedInvalidSettlement = false;

export function allocate() {
  if (allocated < rangeCount) {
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
    if (!pending[offset] && !expired[offset]) {
      continue;
    }

    if (generation[offset] === 1) {
      revokedThrough[offset] = 1;
      generation[offset] = replacementGeneration;
      pending[offset] = false;
      expired[offset] = false;
    }

    return;
  }
}

export function settle(offset: 0 | 1, batch: 1 | 2, isAck: boolean) {
  if (generation[offset] !== batch || pending[offset] || settled[offset]) {
    return;
  }

  if (batch <= revokedThrough[offset]! || batch > generation[offset]!) {
    acceptedInvalidSettlement = true;
  }

  revokedThrough[offset] = batch;
  expired[offset] = false;
  pending[offset] = !isAck;
  settled[offset] = isAck;

  while (cursor < allocated && settled[cursor]) {
    cursor++;
  }
}

export function fenced() {
  return !acceptedInvalidSettlement;
}

export function contiguousCommit() {
  const expected = settled[0] ? (settled[1] ? rangeCount : 1) : 0;

  return cursor === expected && cursor <= allocated;
}
