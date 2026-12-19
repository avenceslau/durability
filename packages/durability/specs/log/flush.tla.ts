const initialRecordCount = 2;
const maxRecordCount = 4;

let end = initialRecordCount;
let hot = 0;
let pending = 0;
let writing = 0;
let stored = 0;
let indexed = 0;
let discarded = false;
let changed = false;

export function append() {
  if (end < maxRecordCount) {
    end++;
  }
}

export function prepare() {
  if (hot !== 0 || writing !== 0) {
    return;
  }

  if (pending === 0) {
    pending = end - 1;
  }

  writing = pending;
}

export function put() {
  if (writing !== 0) {
    if (stored !== 0 && stored !== writing) {
      changed = true;
    }

    stored = writing;
  }
}

export function crash() {
  writing = 0;
}

export function discard() {
  if (hot === 0) {
    discarded = true;
    pending = 0;
    hot = 1;
  }
}

export function finish() {
  if (writing === 0 || stored !== writing) {
    return;
  }

  if (pending === writing) {
    indexed = writing;
    pending = 0;
    hot = writing;
  }

  writing = 0;
}

export function exactRetry() {
  return !changed;
}

export function noDiscardedLocator() {
  return !discarded || indexed === 0;
}

export function indexedBeforeRemoval() {
  return discarded || (hot === indexed && indexed <= stored);
}
