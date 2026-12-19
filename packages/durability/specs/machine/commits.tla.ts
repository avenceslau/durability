type Slot = 0 | 1 | 2 | 3;

type Counts = [number, number, number, number];

const maxAttempts = 3;
const finalRevision = 2;
const otherDefault = 2;
const otherKeyed = 3;

const expectedRevisionsByRequestedAddress: Counts = [0, 0, 0, 0];
const snapshots: Counts = [0, 0, 0, 0];

const timers: [boolean, boolean, boolean, boolean] = [
  false,
  false,
  false,
  false,
];

const messages: Counts = [0, 0, 0, 0];
const memory: Counts = [0, 0, 0, 0];
const notified: Counts = [0, 0, 0, 0];
let attempts = 0;

export function send(
  channel: 0 | 1,
  keyed: boolean,
  outcome: 'commit' | 'throw' | 'rollback'
): void {
  if (attempts === maxAttempts) {
    return;
  }

  const slots = [
    [0, 1],
    [2, 3],
  ] as const;

  const slot = slots[channel][keyed ? 1 : 0];
  const previous = snapshots[slot];
  memory[slot] = previous;

  if (previous === finalRevision) {
    return;
  }

  attempts += 1;
  timers[slot] = previous === 0;
  messages[slot] += 1;

  if (outcome !== 'throw') {
    snapshots[slot] = previous + 1;
    memory[slot] = previous + 1;
  }

  if (outcome !== 'commit') {
    snapshots[slot] = previous;
    timers[slot] = previous === 1;
    messages[slot] -= 1;

    return;
  }

  const expected = keyed
    ? ([1, otherKeyed] as const)
    : ([0, otherDefault] as const);

  expectedRevisionsByRequestedAddress[expected[channel]] += 1;
}

export function confirm(slot: Slot): void {
  if (memory[slot] !== snapshots[slot]) {
    memory[slot] = snapshots[slot];
  }

  notified[slot] = memory[slot];
}

function consistent(slot: Slot): boolean {
  const committed = expectedRevisionsByRequestedAddress[slot];

  return (
    snapshots[slot] === committed &&
    timers[slot] === (committed === 1) &&
    messages[slot] === committed &&
    notified[slot] <= committed
  );
}

export function atomicAndIsolated(): boolean {
  return (
    consistent(0) &&
    consistent(1) &&
    consistent(otherDefault) &&
    consistent(otherKeyed)
  );
}
