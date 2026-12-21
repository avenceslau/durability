let policy = 'unset';
let storedDone = false;
let cachedDone = false;
let keyedDone = false;
let hasQueuedMessage = false;
let hasReplacement = false;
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

export function finish(keyed: boolean, rollsBack: boolean): void {
  if (destroyed || policy === 'unset') {
    return;
  }

  if (keyed) {
    if (!keyedDone && !rollsBack) {
      keyedDone = true;
      hasReplacement = true;
    }

    return;
  }

  cachedDone = storedDone;

  if (cachedDone) {
    refused = true;

    return;
  }

  cachedDone = true;

  if (!rollsBack) {
    finalCommits += 1;
    storedDone = true;
    hasQueuedMessage = true;
  }
}

export function evict(): void {
  if (!destroyed) {
    cachedDone = false;
  }
}

export function delivered(isReplaceMode: boolean): void {
  if (isReplaceMode) {
    hasReplacement = false;
  } else {
    hasQueuedMessage = false;
  }
}

export function alarm(): void {
  if (destroyed || policy === 'retain') {
    return;
  }

  const due =
    storedDone &&
    (policy === 'discardDeliveries' || (!hasQueuedMessage && !hasReplacement));

  cachedDone = storedDone;

  if (!cachedDone) {
    missedDestruction = due;

    return;
  }

  if (policy === 'discardDeliveries' || !(hasQueuedMessage || hasReplacement)) {
    discarded = hasQueuedMessage || hasReplacement;
    hasQueuedMessage = false;
    hasReplacement = false;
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
