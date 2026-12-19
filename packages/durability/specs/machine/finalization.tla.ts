let policy = 'unset';
let storedDone = false;
let cachedDone = false;
let keyedDone = false;
let queue = false;
let replacement = false;
let destroyed = false;
let discarded = false;
let refused = false;
let finalCommits = 0;
let missedDestruction = false;

export function configure(
  mode: 'retain' | 'afterDeliveries' | 'discardDeliveries'
): void {
  if (policy === 'unset') {
    policy = mode;
  }
}

export function finish(keyed: boolean, rollback: boolean): void {
  if (destroyed || policy === 'unset') {
    return;
  }

  if (keyed) {
    if (!keyedDone && !rollback) {
      keyedDone = true;
      replacement = true;
    }

    return;
  }

  cachedDone = storedDone;

  if (cachedDone) {
    refused = true;

    return;
  }

  cachedDone = true;

  if (!rollback) {
    finalCommits += 1;
    storedDone = true;
    queue = true;
  }
}

export function evict(): void {
  if (!destroyed) {
    cachedDone = false;
  }
}

export function delivered(replace: boolean): void {
  if (replace) {
    replacement = false;
  } else {
    queue = false;
  }
}

export function alarm(): void {
  if (destroyed || policy === 'retain') {
    return;
  }

  const due =
    storedDone && (policy === 'discardDeliveries' || (!queue && !replacement));

  cachedDone = storedDone;

  if (!cachedDone) {
    missedDestruction = due;

    return;
  }

  if (policy === 'discardDeliveries' || !(queue || replacement)) {
    discarded = queue || replacement;
    queue = false;
    replacement = false;
    destroyed = true;
  }

  missedDestruction = due && !destroyed;
}

export function onlyFinalDefaultDestroys(): boolean {
  return !destroyed || (storedDone && cachedDone && policy !== 'retain');
}

export function respectDeliveryPolicy(): boolean {
  return !discarded || policy === 'discardDeliveries';
}

export function alarmHonorsFinalState(): boolean {
  return !missedDestruction && finalCommits <= 1;
}

export function onlyFinalRefuses(): boolean {
  return !refused || storedDone;
}
