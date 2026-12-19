import { isHeld } from '../../src/schedule/holds.ts';

type Outcome = 'complete' | 'timeout' | 'interrupted';

type Row = 'running' | 'recording' | 'pending' | 'acknowledged' | 'exhausted';

let row: Row = 'running';
let slot: 'running' | 'settled' | 'free' = 'running';
let outcome: Outcome = 'complete';
let first: Outcome | undefined = undefined;
let delivering = 0;
let failures = 0;
let retryDue = true;
let wake = 3;
let premature = false;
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

  premature = row !== 'pending' || !retryDue;
  delivering = failures + 1;
  first ??= outcome;
}

export function record(result: 'complete' | 'timeout') {
  if (row === 'running') {
    row = 'recording';
    outcome = result;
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

  if (retryDue && !held()) {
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

export function fail(timeout: boolean, retryAt: 1 | 4) {
  if (delivering === 0) {
    return;
  }

  if (timeout) {
    late = delivering;
  }

  failures = delivering;
  retryDue = false;

  if (failures === 2) {
    row = 'exhausted';
  } else {
    wake = held() ? 3 : Math.min(3, retryAt);
    retryDeadline = retryAt;
  }

  delivering = 0;
}

export function rollbackDelivery() {
  delivering = 0;
}

export function retryTime() {
  if (row === 'pending') {
    retryDue = true;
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
  return !premature && (first === undefined || first === outcome);
}

export function wakeBeforeRetry() {
  return row !== 'pending' || retryDue || wake <= retryDeadline;
}

export function redeliveryAvailableWhileHandlerRuns() {
  if (row !== 'pending' || delivering !== 0) {
    return true;
  }

  return !held();
}

export function retryBudget() {
  return (
    (row === 'exhausted') === (failures === 2) &&
    (delivering === 0 ||
      (row === 'pending' &&
        retryDue &&
        delivering === failures + 1 &&
        delivering <= 2))
  );
}
