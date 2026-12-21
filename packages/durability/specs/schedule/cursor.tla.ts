import { nextTick } from '../../src/schedule/cursor.ts';

const lastClockTime = 4;

let now = 0;
let version = 0;
let cancelled = 0;
let installed = 0;
let selectedOffset = 0;
let live = false;
let startAfter = 0;
let jitter = 0;
let next = 0;
let lastFired = 0;
let repeated = false;
let missedAdvance = false;

function occurrence(expression: string, after: number) {
  if (expression === 'paused') {
    // oxlint-disable-next-line repo/no-undefined -- implements public nextOccurrence callback contract returning undefined for no further ticks
    return undefined;
  }

  return after + 1;
}

export function set(request: 1 | 2, offset: 0 | 2) {
  if (request > installed) {
    selectedOffset = offset;
    installed = request;
  }

  if (request <= version) {
    return;
  }

  version = request;
  live = true;
  jitter = offset;
  startAfter = now;
  next = nextTick(occurrence, 'every', now, jitter) ?? 0;
}

export function cancel(request: 1 | 2) {
  cancelled = Math.max(cancelled, request);

  if (request < version) {
    return;
  }

  version = request;
  live = false;
  next = 0;
  jitter = 0;
}

export function advanceClock() {
  if (now < lastClockTime) {
    now += 1;
  }
}

export function reschedule(expression: 'every' | 'paused') {
  if (!live || (next !== 0 && next + jitter <= now)) {
    return;
  }

  next = nextTick(occurrence, expression, now, jitter, startAfter) ?? 0;
}

export function alarm() {
  if (next === 0 || next + jitter > now) {
    return;
  }

  repeated = next <= lastFired;
  lastFired = next;
  next = nextTick(occurrence, 'every', now, jitter, lastFired) ?? 0;
  missedAdvance = next + jitter !== now + 1;
}

export function cancellationWinsTies() {
  const expectedLive = installed > cancelled;

  return (
    version === Math.max(installed, cancelled) &&
    live === expectedLive &&
    (live || next === 0)
  );
}

export function fixedJitter() {
  return !live || jitter === selectedOffset;
}

export function noReplayAfterAcknowledgement() {
  return !repeated;
}

export function collapseMissedTicks() {
  return !missedAdvance;
}
