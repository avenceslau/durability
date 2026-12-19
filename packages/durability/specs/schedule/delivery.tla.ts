import { isHeld } from '../../src/schedule/holds.ts';

type Outcome = 'complete' | 'timeout' | 'interrupted';

type Row = 'running' | 'recording' | 'pending' | 'acknowledged' | 'exhausted';

const nextTickAt = 3;
const maxAttempts = 2;

let row: Row = 'running';
let slot: 'running' | 'settled' | 'free' = 'running';
let outcome: Outcome = 'complete';
let first: Outcome | undefined = undefined;
let delivering = 0;
let failures = 0;
let isRetryDue = true;
let wake = nextTickAt;
let deliveredTooEarly = false;
let late = 0;
let retryDeadline = 0;

function held() {
  return isHeld(
    { scheduled_time: 1, attempt: failures },
    new Map(slot === 'free' ? [] : [[1, slot]]),
    new Map(delivering ? [[1, delivering]] : [])
  );
}

function deliver() {
  if (delivering !== 0) {
    return;
  }

  deliveredTooEarly = row !== 'pending' || !isRetryDue;
  delivering = failures + 1;
  first ??= outcome;
}

export function record(runOutcome: 'complete' | 'timeout') {
  if (row === 'running') {
    row = 'recording';
    outcome = runOutcome;
  }
}

export function commit() {
  if (row !== 'recording') {
    return;
  }

  row = 'pending';
  slot = outcome === 'timeout' ? 'settled' : 'free';
  deliver();
}

export function handlerReturns() {
  if (row !== 'recording' && row !== 'running') {
    slot = 'free';
  }
}

export function alarm() {
  if (row !== 'recording' && row !== 'pending') {
    return;
  }

  if (isRetryDue && !held()) {
    deliver();
  }
}

export function loseInstance() {
  slot = 'free';
  delivering = 0;
  late = 0;

  if (row === 'running' || row === 'recording') {
    row = 'pending';
    outcome = 'interrupted';
  }
}

export function fail(didTimeOut: boolean, retryAt: 1 | 4) {
  if (delivering === 0) {
    return;
  }

  if (didTimeOut) {
    late = delivering;
  }

  failures = delivering;
  isRetryDue = false;

  if (failures === maxAttempts) {
    row = 'exhausted';
  } else {
    wake = held() ? nextTickAt : Math.min(nextTickAt, retryAt);
    retryDeadline = retryAt;
  }

  delivering = 0;
}

export function rollbackDelivery() {
  delivering = 0;
}

export function retryTime() {
  if (row === 'pending') {
    isRetryDue = true;
  }
}

export function acknowledge(attempt: 1 | 2) {
  if (attempt === late) {
    late = 0;

    return;
  }

  if (attempt === delivering) {
    row = 'acknowledged';
    delivering = 0;
  }
}

export function committedBeforeDelivery() {
  return !deliveredTooEarly && (first === undefined || first === outcome);
}

export function wakeBeforeRetry() {
  return row !== 'pending' || isRetryDue || wake <= retryDeadline;
}

export function redeliveryAvailableWhileHandlerRuns() {
  if (row !== 'pending' || delivering !== 0) {
    return true;
  }

  return !held();
}

export function retryBudget() {
  return (
    (row === 'exhausted') === (failures === maxAttempts) &&
    (delivering === 0 ||
      (row === 'pending' &&
        isRetryDue &&
        delivering === failures + 1 &&
        delivering <= maxAttempts))
  );
}
