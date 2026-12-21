const maxAttempts = 2;

let phase = 'delivery';
let attempt = 0;
let active = 0;
let writing = false;
let stored = false;
let hasDeadLetterIntent = false;
let awaitingRemoval = false;
let acknowledged = false;
let staleSettlement = false;
let deliveredAfterDeadLetter = false;

export function runDue() {
  if (active !== 0 || writing || awaitingRemoval || phase === 'removed') {
    return;
  }

  if (phase === 'dead_letter' || attempt >= maxAttempts) {
    phase = 'dead_letter';
    hasDeadLetterIntent = true;
    writing = true;

    return;
  }

  deliveredAfterDeadLetter = hasDeadLetterIntent;
  attempt++;
  active = attempt;
}

export function settle(owner: 1 | 2, outcome: 'ack' | 'retry' | 'deadLetter') {
  const closed = active === 0;

  if (owner !== active) {
    return;
  }

  staleSettlement = owner !== attempt || closed || phase !== 'delivery';
  active = 0;

  if (outcome === 'ack') {
    phase = 'removed';
    acknowledged = true;

    return;
  }

  hasDeadLetterIntent = outcome === 'deadLetter' || attempt === maxAttempts;

  if (outcome === 'deadLetter' || attempt >= maxAttempts) {
    phase = 'dead_letter';
    writing = true;
  }
}

export function crash() {
  active = 0;
  writing = false;
  awaitingRemoval = false;
}

export function finishWrite(writeSucceeded: boolean) {
  if (!writing) {
    return;
  }

  writing = false;

  if (writeSucceeded) {
    stored = true;
    awaitingRemoval = true;
  }
}

export function removeAfterWrite() {
  if (awaitingRemoval) {
    phase = 'removed';
    awaitingRemoval = false;
  }
}

export function terminalIntentSurvives() {
  return (
    (!writing || (hasDeadLetterIntent && phase === 'dead_letter')) &&
    !deliveredAfterDeadLetter &&
    (!hasDeadLetterIntent || phase !== 'delivery')
  );
}

export function removalRequiresSuccess() {
  return (
    (phase !== 'removed' || acknowledged || stored) &&
    (!acknowledged || (phase === 'removed' && !hasDeadLetterIntent)) &&
    (!stored || hasDeadLetterIntent)
  );
}

export function attemptsAreFenced() {
  return (
    !staleSettlement &&
    attempt <= maxAttempts &&
    (active === 0 || (active === attempt && phase === 'delivery'))
  );
}
