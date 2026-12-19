import { exponential } from '../../src/utils.ts';

const initialDelayMs = 3;
const maxDelayMs = 20;
const maxAttempts = 6;

let attempt = 1;
let previous = 0;
let delay = exponential(attempt, initialDelayMs, maxDelayMs);

export const retry = () => {
  if (attempt < maxAttempts) {
    previous = delay;
    attempt += 1;
    delay = exponential(attempt, initialDelayMs, maxDelayMs);
  }
};

export const monotonic = () => previous <= delay && delay <= maxDelayMs;

export const cappedGrowth = () =>
  delay ===
  (attempt === 1 ? initialDelayMs : Math.min(previous * 2, maxDelayMs));
