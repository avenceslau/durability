type Policy = 'operation' | 'alarm' | 'retryingAlarm';

let policy: Policy | 'idle' = 'idle';
let resolvesOnAbort = false;
let aborted = false;
let firstReaction: 'none' | 'handler' | 'timeout' = 'none';
let outcome: 'pending' | 'completed' | 'retry' | 'failed' = 'pending';

export function invoke(kind: Policy, listener: boolean) {
  if (policy !== 'idle') {
    return;
  }

  policy = kind;
  resolvesOnAbort = listener;
}

export function resolveHandler() {
  if (policy !== 'idle' && firstReaction === 'none') {
    firstReaction = 'handler';
  }
}

function rejectTimeout() {
  if (firstReaction === 'none') {
    firstReaction = 'timeout';
  }
}

function notifyAbortListeners() {
  aborted = true;

  if (resolvesOnAbort) {
    resolveHandler();
  }
}

export function fireTimer() {
  if (policy === 'idle' || firstReaction !== 'none') {
    return;
  }

  // Both calls run in one task. The first queued reaction wins Promise.race.
  rejectTimeout();
  notifyAbortListeners();
}

export function settle() {
  if (firstReaction === 'none' || outcome !== 'pending') {
    return;
  }

  if (firstReaction === 'handler') {
    outcome = 'completed';

    return;
  }

  outcome = policy === 'alarm' ? 'failed' : 'retry';
}

export function settlementMatchesTrigger() {
  if (outcome === 'pending') {
    return true;
  }

  if (!aborted) {
    return outcome === 'completed';
  }

  return policy === 'alarm' ? outcome === 'failed' : outcome === 'retry';
}
