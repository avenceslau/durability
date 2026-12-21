// One channel and name. Zero denotes no occurrence; other IDs are fresh generations.
let latest = 1;
let pending = 1;
let running = 0;
let deleted = 0;
let aborted = false;

export function start() {
  if (running === 0 && pending !== 0) {
    running = pending;
  }
}

export function replace() {
  if (latest < 3) {
    latest += 1;
    pending = latest;
  }
}

export function commitCancel() {
  if (deleted === 0 && pending !== 0) {
    deleted = pending;
    pending = 0;
  }
}

// The controller lookup happens after the deletion transaction resolves.
export function notifyController() {
  if (deleted === 0) {
    return;
  }

  if (running === deleted) {
    aborted = true;
  }

  deleted = 0;
}

export function settle(retry: boolean) {
  if (running === 0) {
    return;
  }

  if (pending === running && !retry) {
    pending = 0;
  }

  running = 0;
  aborted = false;
}

type Before = {
  deleted: number;
  pending: number;
  running: number;
  aborted: boolean;
};

/** @always */
export function deletePendingGeneration(before: Before) {
  if (before.deleted === 0 && deleted !== 0) {
    return pending === 0 && deleted === before.pending;
  }

  return true;
}

/** @always */
export function abortOnlyDeletedOccurrence(before: Before) {
  if (aborted && !before.aborted) {
    return before.deleted !== 0 && running === before.deleted;
  }

  return true;
}

/** @always */
export function signalMatchingAttempt(before: Before) {
  if (
    before.deleted !== 0 &&
    deleted === 0 &&
    before.running === before.deleted
  ) {
    return aborted;
  }

  return true;
}

/** @always */
export function staleSettlementPreservesRow(before: Before) {
  if (
    before.running !== 0 &&
    running === 0 &&
    before.running !== before.pending
  ) {
    return pending === before.pending;
  }

  return true;
}
