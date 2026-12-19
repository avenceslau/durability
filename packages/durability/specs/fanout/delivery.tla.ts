let phase = 'delivery';
let attempt = 0;
let active = 0;
let writing = false;
let stored = false;
let intent = false;
let awaitingRemoval = false;
let acknowledged = false;
let staleSettlement = false;
let consumerAfterIntent = false;

export function runDue() {
  if (active !== 0 || writing || awaitingRemoval || phase === 'removed') {
    return;
  }

  if (phase === 'dead_letter' || attempt >= 2) {
    phase = 'dead_letter';
    intent = true;
    writing = true;

    return;
  }

  consumerAfterIntent = intent;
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

  intent = outcome === 'deadLetter' || attempt === 2;

  if (outcome === 'deadLetter' || attempt >= 2) {
    phase = 'dead_letter';
    writing = true;
  }
}

export function crash() {
  active = 0;
  writing = false;
  awaitingRemoval = false;
}

export function finishWrite(success: boolean) {
  if (!writing) {
    return;
  }

  writing = false;

  if (success) {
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
    (!writing || (intent && phase === 'dead_letter')) &&
    !consumerAfterIntent &&
    (!intent || phase !== 'delivery')
  );
}

export function removalRequiresSuccess() {
  return (
    (phase !== 'removed' || acknowledged || stored) &&
    (!acknowledged || (phase === 'removed' && !intent)) &&
    (!stored || intent)
  );
}

export function attemptsAreFenced() {
  return (
    !staleSettlement &&
    attempt <= 2 &&
    (active === 0 || (active === attempt && phase === 'delivery'))
  );
}
