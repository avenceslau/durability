type Generation = 'original' | 'replacement';

let purged = false;
let originalRunning = true;
let replacement: 'absent' | 'running' | 'settled' = 'absent';
let active: Generation | 'none' = 'original';
let tracked = true;
let emptyPasses = 0;

export function purge() {
  purged = true;
}

export function reuseAndClaim() {
  if (!purged || replacement !== 'absent') {
    return;
  }

  replacement = 'running';
  active = 'replacement';
  tracked = true;
}

export function settle(generation: Generation) {
  if (generation === 'original') {
    if (!originalRunning) {
      return;
    }

    originalRunning = false;
  } else {
    if (replacement !== 'running') {
      return;
    }

    replacement = 'settled';
  }

  if (active === generation) {
    active = 'none';
    tracked = false;
  }
}

export function earlyAlarm() {
  // The due replacement is visible to the scheduler but filtered by the helper.
  if (
    replacement === 'running' &&
    !tracked &&
    active === 'replacement' &&
    emptyPasses < 2
  ) {
    emptyPasses++;
  }
}

export function trackingMatchesExecution() {
  return (
    tracked === (active !== 'none') &&
    (replacement !== 'running' || active === 'replacement') &&
    (replacement !== 'settled' || active === 'none')
  );
}

export function noRepeatedEmptyPass() {
  return emptyPasses < 2;
}
