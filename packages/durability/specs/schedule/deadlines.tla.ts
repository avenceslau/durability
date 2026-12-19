import { nextTick } from '../../src/schedule/cursor.ts';

const answers = {
  same: 4,
  past: 3,
  fraction: 5.5,
  last: Number.MAX_SAFE_INTEGER,
  none: undefined,
  next: 5,
};

let result: keyof typeof answers = 'none';
let jitter = 0;

export function calculate(
  answer: 'same' | 'past' | 'fraction' | 'last' | 'none' | 'next',
  offset: 0 | 1 | 2
) {
  result = answer;
  jitter = offset;
}

export function onlySafeFutureTicks() {
  const expected =
    result === 'none' ||
    result === 'next' ||
    (result === 'last' && jitter === 0);

  try {
    const tick = nextTick(() => answers[result], 'tick', 4, jitter);

    return expected && tick === answers[result];
  } catch (error) {
    return !expected && error instanceof RangeError;
  }
}
