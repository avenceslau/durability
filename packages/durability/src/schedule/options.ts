import { assertPositiveInteger } from '../shared/policy.ts';
import { isFunction, isNumber, isObject } from '../shared/predicates.ts';
import { exponential, jitter } from '../utils.ts';
import type { ScheduleDefinition, DurabilityScheduleConfig } from './types.ts';

// setTimeout overflows past 2^31 - 1 ms.
export const maxDelayMs = 2 ** 31 - 1;
const defaultMaxConcurrentRuns = 10;
const defaultRunTimeoutMs = 15 * 60_000;
const defaultOutcomeTimeoutMs = 60_000;
const defaultMaxOutcomeAttempts = 10;

export const assertNonNegative = (name: string, count: number): void => {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
};

const assertJitter = (name: string, jitterMs: number): void => {
  assertNonNegative(name, jitterMs);

  if (jitterMs > maxDelayMs) {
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

const assertDelay = (name: string, delayMs: number): void => {
  assertPositiveInteger(name, delayMs);

  if (delayMs > maxDelayMs) {
    throw new RangeError(`${name} must be at most ${maxDelayMs}`);
  }
};

export function scheduleOptions(config: DurabilityScheduleConfig) {
  for (const name of ['nextOccurrence', 'run'] as const) {
    if (!isFunction(config[name])) {
      throw new TypeError(`Schedule requires a ${name} function`);
    }
  }

  if (config.onOutcome !== undefined && !isFunction(config.onOutcome)) {
    throw new TypeError('Schedule onOutcome must be a function');
  }

  const nextOccurrence = config.nextOccurrence;
  const run = config.run;
  const onOutcome = config.onOutcome ?? null;

  const maxConcurrentRuns =
    config.maxConcurrentRuns ?? defaultMaxConcurrentRuns;

  assertPositiveInteger('maxConcurrentRuns', maxConcurrentRuns);

  const runTimeoutMs = config.runTimeoutMs ?? defaultRunTimeoutMs;
  assertDelay('runTimeoutMs', runTimeoutMs);

  const outcomeTimeoutMs = config.outcomeTimeoutMs ?? defaultOutcomeTimeoutMs;
  assertDelay('outcomeTimeoutMs', outcomeTimeoutMs);

  const maxOutcomeAttempts =
    config.outcomeRetries?.maxAttempts ?? defaultMaxOutcomeAttempts;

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

export type OutcomeOptions = Pick<
  ScheduleOptions,
  'outcomeTimeoutMs' | 'maxOutcomeAttempts' | 'delay'
> & { onOutcome: NonNullable<ScheduleOptions['onOutcome']> };
