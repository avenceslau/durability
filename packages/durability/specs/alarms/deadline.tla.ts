// Model the durable outcome of calculating a successor, not the SQL transaction.
let now = 0;
let delay = 1;
let deadline = 0;
let operation = 'initial';
let outcome = 'initial';

export function calculate(
  modernClock: boolean,
  sample: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7,
  request: 'raise' | 'success' | 'failure'
) {
  if (operation !== 'initial') {
    return;
  }

  now = modernClock ? 1_700_000_000_000 : 0;
  const room = Number.MAX_SAFE_INTEGER - now;

  const periods = [
    0.00001,
    1.00001,
    0.5,
    1,
    room,
    room + 1,
    0,
    Number.MAX_SAFE_INTEGER,
  ] as const;

  delay = periods[sample];
  operation = request;
  const candidate = now + Math.ceil(delay);

  if (delay > 0 && Number.isSafeInteger(candidate)) {
    deadline = candidate;
    outcome = 'scheduled';

    return;
  }

  if (request === 'raise') {
    outcome = 'rejected';

    return;
  }

  outcome = request === 'success' ? 'removed' : 'failed';
}

export function firstWholeMillisecond() {
  if (
    operation === 'initial' ||
    delay <= 0 ||
    delay > Number.MAX_SAFE_INTEGER - now
  ) {
    return true;
  }

  const elapsed = deadline - now;

  return (
    outcome === 'scheduled' &&
    Number.isSafeInteger(deadline) &&
    deadline > now &&
    elapsed >= delay &&
    elapsed - 1 < delay
  );
}

export function invalidDeadlineDoesNotReschedule() {
  if (
    operation === 'initial' ||
    (delay > 0 && delay <= Number.MAX_SAFE_INTEGER - now)
  ) {
    return true;
  }

  return (
    deadline === 0 &&
    ((operation === 'raise' && outcome === 'rejected') ||
      (operation === 'success' && outcome === 'removed') ||
      (operation === 'failure' && outcome === 'failed'))
  );
}
