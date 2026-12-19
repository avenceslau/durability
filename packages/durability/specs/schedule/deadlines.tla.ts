import { nextTick } from '../../src/schedule/cursor.ts';

const now = 4;

const answers = {
  same: now,
  past: now - 1,
  fraction: 5.5,
  last: Number.MAX_SAFE_INTEGER,
  none: undefined,
  next: now + 1,
};

let selectedAnswer: keyof typeof answers = 'none';
let jitter = 0;

export function calculate(
  answer: 'same' | 'past' | 'fraction' | 'last' | 'none' | 'next',
  offset: 0 | 1 | 2
) {
  selectedAnswer = answer;
  jitter = offset;
}

export function onlySafeFutureTicks() {
  const expected =
    selectedAnswer === 'none' ||
    selectedAnswer === 'next' ||
    (selectedAnswer === 'last' && jitter === 0);

  try {
    const tick = nextTick(() => answers[selectedAnswer], 'tick', now, jitter);

    return expected && tick === answers[selectedAnswer];
  } catch (error) {
    return !expected && error instanceof RangeError;
  }
}
