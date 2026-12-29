import { TLA } from 'tla';

const noAlarm = 0;
const noLaterCommit = -1;
const minDelayTicks = 2;
const maxClockTicks = 2;
const maxSavepoints = 3;

let now = 0;
let stage = 'idle';
let startDue = noAlarm;
let pending = noAlarm;
let snapshot = noAlarm;
let physical = noAlarm;
let cached = noAlarm;
let timer = noAlarm;

// Only the read can admit savepoints. Clear the count on exit so equivalent histories merge.
let savepoints = 0;
let isDelivering = false;
let alarmBeforeLaterCommit = noLaterCommit;
let isRetryRequested = false;
let hasWrittenRetry = false;

function applyDeadline(current: number): void {
  cached = current;

  if (pending === noAlarm) {
    if (!isDelivering) {
      physical = noAlarm;
      cached = noAlarm;
    }

    return;
  }

  const target = Math.max(pending, now + minDelayTicks);

  if (current < pending || current > target) {
    physical = target;
    cached = target;
  }
}

export function startTransaction(
  original: 0 | 1 | 3 | 5,
  remaining: 0 | 1 | 3 | 6,
  delivering: boolean
): void {
  if (stage !== 'idle') {
    return;
  }

  isDelivering = delivering;
  startDue = original;
  physical = original === noAlarm ? noAlarm : Math.max(original, minDelayTicks);
  cached = physical;
  snapshot = physical;
  pending = remaining;
  stage = 'reading';
}

export function tick(): void {
  if (stage === 'reading' && now < maxClockTicks) {
    now += 1;
  }
}

export function savepoint(due: 0 | 1 | 3 | 5, shouldRollBack: boolean): void {
  if (stage !== 'reading' || savepoints === maxSavepoints) {
    return;
  }

  savepoints += 1;

  if (!shouldRollBack) {
    pending = due;
  }
}

export function resume(): void {
  if (stage === 'reading') {
    savepoints = 0;
    applyDeadline(snapshot);
    stage = 'written';
  }
}

export function abort(): void {
  if (stage === 'reading' || stage === 'written') {
    savepoints = 0;
    physical = snapshot;
    pending = startDue;
    stage = 'aborted';
  }
}

function earlyTimer(): number {
  return pending < now + minDelayTicks ? pending : noAlarm;
}

function startTimer(): void {
  const early = earlyTimer();
  const isWaiting = timer > now;

  if (!isWaiting || (early !== noAlarm && early < timer)) {
    timer = early;
  }
}

export function laterCommit(due: 0 | 1 | 3 | 5): void {
  if (stage !== 'written' && stage !== 'done') {
    return;
  }

  if (alarmBeforeLaterCommit !== noLaterCommit || hasWrittenRetry) {
    return;
  }

  alarmBeforeLaterCommit = physical;
  pending = due;
  applyDeadline(cached);
  startTimer();
}

export function finish(): void {
  if (stage === 'written') {
    startTimer();
    stage = 'done';
  }
}

export function requestRetry(): void {
  if (stage === 'reading' || stage === 'written') {
    isRetryRequested = true;
  }
}

export function armRetry(): void {
  if (stage !== 'done' && stage !== 'aborted') {
    return;
  }

  if (isRetryRequested && !hasWrittenRetry) {
    physical = now + minDelayTicks;
    cached = physical;
    hasWrittenRetry = true;
  }
}

function reconciled(): boolean {
  return !hasWrittenRetry && (stage === 'written' || stage === 'done');
}

export function survivingWorkHasPhysicalWake(): boolean {
  if (hasWrittenRetry) {
    return physical !== noAlarm;
  }

  if (stage === 'aborted') {
    return pending === startDue && physical === snapshot;
  }

  if (!reconciled()) {
    return physical === snapshot;
  }

  if (pending === noAlarm) {
    return isDelivering || physical === noAlarm;
  }

  return coversWork(physical);
}

function previousAlarm(): number {
  return alarmBeforeLaterCommit === noLaterCommit
    ? snapshot
    : alarmBeforeLaterCommit;
}

function coversWork(alarm: number): boolean {
  return alarm >= pending && alarm <= Math.max(pending, now + minDelayTicks);
}

export function doesNotPostponeStoredFallback(): boolean {
  if (!reconciled()) {
    return true;
  }

  const previous = previousAlarm();

  if (pending === noAlarm) {
    return !isDelivering || physical === previous;
  }

  return !coversWork(previous) || physical === previous;
}

export function newFallbackUsesReconciliationTime(): boolean {
  if (!reconciled() || pending === noAlarm) {
    return true;
  }

  return (
    coversWork(previousAlarm()) ||
    physical === Math.max(pending, now + minDelayTicks)
  );
}

export function cacheMatchesPhysical(): boolean {
  return stage === 'aborted' || cached === physical;
}

export function liveDeadline(): boolean {
  const early = earlyTimer();

  return (
    stage !== 'done' ||
    early === noAlarm ||
    (timer !== noAlarm && timer <= early)
  );
}

export function fallbackAlarmPreserved(): boolean {
  if (!hasWrittenRetry) {
    return true;
  }

  return (
    (stage === 'done' || stage === 'aborted') &&
    physical === now + minDelayTicks
  );
}

function settled(): boolean {
  return (
    (stage === 'done' || stage === 'aborted') &&
    (!isRetryRequested || hasWrittenRetry)
  );
}

export const reconciling = TLA.leadsTo(
  () => stage !== 'idle' && !settled(),
  settled
);

TLA.fair(resume, finish, armRetry);
