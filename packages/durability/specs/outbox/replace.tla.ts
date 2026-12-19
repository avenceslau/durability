let latest = 0;
let pending = 0;
let inFlight = 0;
let acknowledged = 0;
let waiting = false;
let lastRetry = 0;

export function stage() {
  if (latest < 2) {
    latest++;
    pending = latest;
    waiting = false;
  }
}

export function claim() {
  if (inFlight === 0 && !waiting && pending !== 0) {
    inFlight = pending;
  }
}

export function settle(retry: boolean) {
  if (inFlight === 0) {
    return;
  }

  if (retry) {
    lastRetry = inFlight;
  } else {
    acknowledged = inFlight;
  }

  if (pending === inFlight) {
    if (retry) {
      waiting = true;
    } else {
      pending = 0;
    }
  }

  inFlight = 0;
}

export function retryDue() {
  waiting = false;
}

export function onlyDelaysRetriedVersion() {
  return !waiting || (pending !== 0 && pending === lastRetry);
}

export function keepsNewest() {
  return pending === (latest === acknowledged ? 0 : latest);
}
