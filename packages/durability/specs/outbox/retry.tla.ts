import { entityOf } from '../../src/outbox/entries.ts';

const limit = 2 ** 31 - 1;
let failures = 0;
let storedAttempt = 0;
let deadLettered = false;
let requiredDelay = 0;
let scheduledDelay = 0;
let settledAttempt = 0;
let settledKey = '';
let eventKey = '';

export function fail(
  policy: -1 | 0 | 10,
  quarters: 0 | 5 | 7 | 360001,
  aboveCap: boolean,
  editedAttempt: 0 | 1 | 5
) {
  if (failures === 2) {
    return;
  }

  const entry = { key: 'head', attempt: storedAttempt + 1 };
  const argument = { ...entry };
  argument.attempt = editedAttempt;
  argument.key = 'changed';

  failures++;
  settledAttempt = entry.attempt;
  settledKey = entry.key;
  eventKey = entityOf('queue', 'orders', {
    key: 'head',
    generation: 1,
  }).id;

  if (entry.attempt >= 2) {
    deadLettered = true;

    return;
  }

  const floor = aboveCap ? limit + 1 : quarters / 4;
  const delay = policy < 0 ? 60_000 : policy;
  scheduledDelay = Math.min(Math.max(delay, Math.ceil(floor)), limit);
  requiredDelay = Math.max(
    policy === -1 ? 60_000 : policy,
    Math.min(floor, limit)
  );

  if (Number.isSafeInteger(scheduledDelay)) {
    storedAttempt = entry.attempt;
  }
}

export function recordsFailure() {
  return storedAttempt === Math.min(failures, 1);
}

export function respectsFloor() {
  return (
    Number.isSafeInteger(scheduledDelay) &&
    scheduledDelay >= requiredDelay &&
    scheduledDelay < requiredDelay + 1
  );
}

export function preservesAttempt() {
  return (
    settledAttempt === failures &&
    settledKey === eventKey &&
    (failures === 0 || eventKey === 'head') &&
    deadLettered === (failures === 2)
  );
}
