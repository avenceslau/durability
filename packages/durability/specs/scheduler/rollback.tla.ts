import { TLA } from 'tla';

// Engine.commit and checkKnownAlarm. Each write replaces the earliest deadline.
// Zero means absent. Time is fixed at 0, with minimum physical delay 2.
let pending = 0;
let physical = 0;
let cached = 0;
let timer = 0;
let commits = 0;
let requested = false;
let stage = 'idle';
let observed = 0;

function needsChange(alarm: number, due: number): boolean {
  if (due === 0) {
    return alarm !== 0;
  }

  return alarm < due || alarm > Math.max(due, 2);
}

function schedule(due: number): void {
  if (needsChange(cached, due)) {
    cached = due === 0 ? 0 : Math.max(2, due);
    physical = cached;
  }

  timer = due < 2 ? due : 0;
}

export function commit(due: 0 | 1 | 2 | 3, rollback: boolean): void {
  if (commits === 3) {
    return;
  }

  commits += 1;
  const before = physical;
  schedule(due);

  // The caller can undo SQL and the alarm after commit returns, not memory.
  if (rollback) {
    physical = before;
  } else {
    pending = due;
  }

  requested = true;
}

export function readAlarm(): void {
  if (stage === 'idle' && requested) {
    requested = false;
    observed = physical;
    stage = 'reading';
  }
}

export function compare(): void {
  if (stage !== 'reading') {
    return;
  }

  stage = 'idle';

  if (requested) {
    return;
  }

  cached = observed;

  if (needsChange(observed, pending)) {
    stage = 'repairing';
  } else {
    timer = pending < 2 ? pending : 0;
  }
}

export function refresh(): void {
  if (stage === 'repairing') {
    cached = physical;
    schedule(pending);
    stage = 'idle';
  }
}

function settled(): boolean {
  return !requested && stage === 'idle';
}

export function physicalDeadline(): boolean {
  return !settled() || physical === (pending === 0 ? 0 : Math.max(pending, 2));
}

export function liveDeadline(): boolean {
  return !settled() || timer === (pending === 1 ? 1 : 0);
}

export const checking = TLA.leadsTo(() => !settled(), settled);

TLA.fair(readAlarm, compare, refresh);
