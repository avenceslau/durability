let now = 0;
let start = 1;
let occurrence = 1;
let deadline = 1;
let listedStart = 0;
let listedOccurrence = 0;
let running = true;
let interrupted = false;
let early = false;
let expiredRestart = false;

export function tick(): void {
  if (now < 2 && listedStart === 0) {
    now += 1;
  }
}

export function listDue(): void {
  if (deadline !== 0 && deadline <= now && listedStart === 0) {
    listedStart = start;
    listedOccurrence = occurrence;
  }
}

export function reenter(): void {
  if (deadline !== 0 && occurrence === 1) {
    occurrence = 2;
    deadline = now + 1;
    interrupted = false;
    running = true;
  }
}

export function deleteAndStart(): void {
  if (start === 1) {
    start = 2;
    occurrence = 1;
    deadline = now + 1;
    interrupted = false;
    running = true;
  }
}

export function evict(): void {
  if (listedStart === 0) {
    running = false;
    interrupted = deadline !== 0;
  }
}

export function fire(): void {
  if (listedStart === 0) {
    return;
  }

  if (listedStart === start && listedOccurrence === occurrence) {
    if (deadline > now) {
      early = true;
    }

    deadline = 0;
    occurrence = 0;
    running = false;
    interrupted = false;
  }

  listedStart = 0;
  listedOccurrence = 0;
}

export function recover(leaveOnInterruption: boolean): void {
  if (!interrupted || deadline <= now) {
    return;
  }

  interrupted = false;

  if (leaveOnInterruption) {
    deadline = 0;
    occurrence = 0;

    return;
  }

  expiredRestart = deadline <= now;
  running = true;
}

export function noEarlyExpiry(): boolean {
  return !early;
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
