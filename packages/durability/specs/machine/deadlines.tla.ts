const lastTick = 2;
const lastStart = 3;

let now = 0;
let start = 1;
let occurrence = 1;
let deadline = 1;
let listed = false;
let listedOccurrence = 0;
let deletedStart = 0;
let running = true;
let interrupted = false;
let expiredEarly = false;
let expiredRestart = false;

export function tick(): void {
  if (now < lastTick && !listed) {
    now += 1;
  }
}

export function listDue(): void {
  if (deadline !== 0 && deadline <= now && !listed) {
    listed = true;
    listedOccurrence = occurrence;
  }
}

function enter(): void {
  occurrence += 1;
  deadline = now + 1;
  interrupted = false;
  running = true;
}

function recordDeletion(): void {
  if (listed && deletedStart === 0) {
    deletedStart = start;
  }
}

export function reenter(): void {
  if (deadline !== 0 && occurrence === 1) {
    enter();
  }
}

export function deleteAndStart(): void {
  if (start < lastStart) {
    recordDeletion();
    start += 1;
    occurrence = 0;
    enter();
  }
}

export function rollbackDelete(): void {
  if (listed && deadline !== 0) {
    recordDeletion();
  }
}

export function evict(): void {
  if (!listed) {
    running = false;
    interrupted = deadline !== 0;
  }
}

export function fire(): void {
  if (!listed) {
    return;
  }

  const stale = deletedStart !== 0 && start !== deletedStart;

  if (!stale && listedOccurrence === occurrence) {
    if (deadline > now) {
      expiredEarly = true;
    }

    deadline = 0;
    occurrence = 0;
    running = false;
    interrupted = false;
  }

  listed = false;
  listedOccurrence = 0;
  deletedStart = 0;
}

export function recover(shouldLeaveOnInterruption: boolean): void {
  if (!interrupted || deadline <= now) {
    return;
  }

  interrupted = false;

  if (shouldLeaveOnInterruption) {
    deadline = 0;
    occurrence = 0;

    return;
  }

  expiredRestart = deadline <= now;
  running = true;
}

export function noEarlyExpiry(): boolean {
  return !expiredEarly;
}

export function activeWorkMatchesDeadline(): boolean {
  if (deadline === 0) {
    return !running && !interrupted && occurrence === 0;
  }

  return occurrence !== 0 && running !== interrupted;
}

export function noExpiredRestart(): boolean {
  return !expiredRestart;
}
