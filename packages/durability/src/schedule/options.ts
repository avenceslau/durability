import { assertPositiveInteger } from '../shared/policy.js';
import { isFunction, isNumber, isObject } from '../shared/predicates.js';
import { exponential, jitter } from '../utils.js';
import type { ScheduleDefinition, DurabilityScheduleConfig } from './types.js';

// setTimeout overflows past 2^31 - 1 ms.
export const maxDelayMs = 2 ** 31 - 1;

export const assertNonNegative = (name: string, value: number): void => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
};

const assertJitter = (name: string, value: number): void => {
  assertNonNegative(name, value);

  if (value > maxDelayMs) {
    throw new RangeError(`${name} must be at most ${maxDelayMs}`);
  }
};

export const pickJitter = (
  jitterMs: ScheduleDefinition['jitterMs'] = 0
): number => {
  if (isNumber(jitterMs)) {
    assertJitter('Schedule jitterMs', jitterMs);

    return jitterMs;
  }

  if (!isObject(jitterMs)) {
    throw new TypeError('Schedule jitterMs must be a number or { maxMs }');
  }

  assertJitter('Schedule jitterMs.maxMs', jitterMs.maxMs);

  return Math.floor(Math.random() * (jitterMs.maxMs + 1));
};

const assertDelay = (name: string, value: number): void => {
  assertPositiveInteger(name, value);

  if (value > maxDelayMs) {
    throw new RangeError(`${name} must be at most ${maxDelayMs}`);
  }
};

export function scheduleOptions(config: DurabilityScheduleConfig) {
  for (const name of ['nextOccurrence', 'run', 'onOutcome'] as const) {
    if (!isFunction(config[name])) {
      throw new TypeError(`Schedule requires a ${name} function`);
    }
  }

  const nextOccurrence = config.nextOccurrence;
  const run = config.run;
  const onOutcome = config.onOutcome;
  const maxConcurrentRuns = config.maxConcurrentRuns ?? 10;
  assertPositiveInteger('maxConcurrentRuns', maxConcurrentRuns);

  const runTimeoutMs = config.runTimeoutMs ?? 15 * 60_000;
  assertDelay('runTimeoutMs', runTimeoutMs);

  const outcomeTimeoutMs = config.outcomeTimeoutMs ?? 60_000;
  assertDelay('outcomeTimeoutMs', outcomeTimeoutMs);

  const maxOutcomeAttempts = config.outcomeRetries?.maxAttempts ?? 10;
  assertPositiveInteger('outcomeRetries.maxAttempts', maxOutcomeAttempts);

  const delay: (attempt: number) => number =
    config.outcomeRetries?.delay ?? ((attempt) => jitter(exponential(attempt)));

  return {
    nextOccurrence,
    run,
    onOutcome,
    maxConcurrentRuns,
    runTimeoutMs,
    outcomeTimeoutMs,
    maxOutcomeAttempts,
    delay,
  };
}

export type ScheduleOptions = ReturnType<typeof scheduleOptions>;
