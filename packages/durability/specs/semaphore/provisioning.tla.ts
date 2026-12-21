type Amount =
  | 'negative'
  | 'zero'
  | 'one'
  | 'fraction'
  | 'ratio'
  | 'unsafe'
  | 'overflow'
  | 'max';

let phase = 'ready';
let expectedLeases = -1;
let grants = 0;
let leases = 0;
let ceiling = 0;

export function configure(mode: 'under' | 'over', amount: Amount) {
  if (phase !== 'ready') {
    return;
  }

  const limit = 3;
  const ratio = amount === 'ratio' || amount === 'overflow';
  let value = 1;

  if (amount === 'negative') {
    value = -1;
  } else if (amount === 'zero') {
    value = 0;
  } else if (amount === 'fraction' || amount === 'ratio') {
    value = 0.5;
  } else if (amount === 'unsafe') {
    value = 2 ** 53;
  } else if (amount === 'overflow') {
    value = Number.MAX_VALUE;
  } else if (amount === 'max') {
    value = Number.MAX_SAFE_INTEGER;
  }

  if (amount === 'zero') {
    expectedLeases = 0;
  } else if (amount === 'one' || amount === 'ratio') {
    expectedLeases = 1;
  } else if (mode === 'under' && amount === 'max') {
    expectedLeases = 2;
  }

  const count = ratio ? Math.floor(limit * value) : value;
  const combined = mode === 'over' ? limit + count : limit;

  if (
    count < 0 ||
    !Number.isSafeInteger(count) ||
    !Number.isSafeInteger(combined)
  ) {
    phase = 'rejected';

    return;
  }

  leases = mode === 'over' ? count : Math.min(limit - 1, count);
  grants = mode === 'over' ? limit : limit - leases;
  ceiling = combined;
  phase = 'allocated';
}

export function acceptsExactlyValidBudgets() {
  return (
    phase === 'ready' ||
    (phase === 'rejected' && expectedLeases === -1) ||
    (phase === 'allocated' && expectedLeases >= 0 && leases === expectedLeases)
  );
}

export function readableCounts() {
  return (
    Number.isSafeInteger(grants) &&
    Number.isSafeInteger(leases) &&
    Number.isSafeInteger(ceiling) &&
    grants + leases === ceiling &&
    (phase !== 'allocated' || (grants >= 1 && leases >= 0))
  );
}
