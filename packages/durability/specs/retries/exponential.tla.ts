import { exponential } from '../../src/utils.ts';

const initial = 3;
const cap = 20;
let attempt = 1;
let previous = 0;
let delay = exponential(attempt, initial, cap);

export const retry = () => {
  if (attempt < 6) {
    previous = delay;
    attempt += 1;
    delay = exponential(attempt, initial, cap);
  }
};

export const monotonic = () => previous <= delay && delay <= cap;

export const cappedGrowth = () =>
  delay === (attempt === 1 ? initial : Math.min(previous * 2, cap));
