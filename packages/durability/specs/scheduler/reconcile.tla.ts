// Engine.reconcilePhysicalAlarm: one transaction and one synchronous commit.
// Zero means absent. Clock 0 or 1, minimum delay 2, original deadline 5.
let now = 0;
let pending = 5;
let physical = 5;
let timer = 0;
let writes = 0;
let snapshot = 0;
let readAtWrite = 0;
let stage = 'idle';
let committed = false;
let firstFallback = 0;

function applyDeadline(current: number): void {
  const target = pending === 0 ? 0 : Math.max(pending, now + 2);

  if (current >= pending && current <= target) {
    return;
  }

  physical = target;
  writes += 1;
}

function readAlarm(): void {
  snapshot = physical;
  readAtWrite = writes;
}

export function startTransaction(remaining: 0 | 6): void {
  if (stage !== 'idle') {
    return;
  }

  pending = remaining;
  readAlarm();
  stage = 'reading';
}

export function tick(): void {
  if (stage === 'reading') {
    now = 1;
  }
}

export function commit(due: 1 | 3 | 5): void {
  if (stage === 'idle' || committed) {
    return;
  }

  committed = true;
  pending = due;
  applyDeadline(physical);
  timer = due < now + 2 ? due : 0;
  firstFallback = Math.max(due, now + 2);
}

/** @fair */
export function resume(): void {
  if (stage !== 'reading') {
    return;
  }

  if (readAtWrite !== writes) {
    readAlarm();

    return;
  }

  applyDeadline(snapshot);
  stage = 'written';
}

/** @fair */
export function finish(): void {
  if (stage === 'written') {
    timer = pending < now + 2 ? pending : 0;
    stage = 'done';
  }
}

export function physicalDeadline(): boolean {
  if (committed) {
    return physical === firstFallback;
  }

  return stage === 'reading' || physical === pending;
}

export function liveDeadline(): boolean {
  return !finished() || timer === (pending < now + 2 ? pending : 0);
}

function finished(): boolean {
  return stage === 'done';
}

/** @leadsTo finished */
export function reconciling(): boolean {
  return stage === 'reading';
}
