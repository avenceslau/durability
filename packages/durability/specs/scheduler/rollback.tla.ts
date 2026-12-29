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
let canUndo = false;
let isCheckedInside = false;
let undoPending = 0;
let undoPhysical = 0;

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

  startTimer(due);
}

function startTimer(due: number): void {
  if (due === 1) {
    timer = 1;
  }
}

function isReadOutstanding(): boolean {
  return requested || stage === 'reading';
}

export function commit(due: 0 | 1 | 2 | 3, rollback: boolean): void {
  if (commits === 3) {
    return;
  }

  commits += 1;
  canUndo = !rollback && !isReadOutstanding();
  isCheckedInside = canUndo && stage === 'idle';
  undoPending = pending;
  undoPhysical = physical;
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
    startTimer(pending);
  }
}

export function refresh(): void {
  if (stage === 'repairing') {
    canUndo = canUndo && isCheckedInside;
    cached = physical;
    schedule(pending);
    stage = 'idle';
  }
}

export function rollBackLate(): void {
  if (!canUndo) {
    return;
  }

  canUndo = false;
  pending = undoPending;
  physical = undoPhysical;
}

function settled(): boolean {
  return !requested && stage === 'idle';
}

export function physicalDeadline(): boolean {
  return !settled() || physical === (pending === 0 ? 0 : Math.max(pending, 2));
}

export function liveDeadline(): boolean {
  return !settled() || pending !== 1 || timer === 1;
}

export const checking = TLA.leadsTo(() => !settled(), settled);

TLA.fair(readAlarm, compare, refresh);
