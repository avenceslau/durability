import { TLA } from 'tla';

let phase = 'issued';
let remaining = 0;
let charged = 1;
let drawn = 0;
let admittedByGrant = false;
let stopped = false;
let refreshed = false;

export function deliver(seconds: -1 | 0 | 5 | 30 | 31) {
  if (phase !== 'issued') {
    return;
  }

  remaining = seconds;
  stopped = remaining <= 30;
  phase = stopped ? 'retiring' : 'drawable';
}

export function delayedRefresh() {
  if (phase === 'issued' || refreshed) {
    return;
  }

  refreshed = true;

  if (!stopped) {
    remaining = 120;
  }
}

export function draw() {
  if (phase === 'drawable' && remaining > 30) {
    drawn = 1;
    phase = 'running';
  }
}

export function retire() {
  if (phase === 'retiring') {
    charged = drawn;
    phase = 'waiting';
  }
}

// Another job has released its grant; only the one-permit group can block us.
export function nextRound() {
  if (phase === 'waiting' && charged === 0) {
    admittedByGrant = true;
    phase = 'running';
  }
}

export function backedAdmission() {
  return (
    drawn <= charged &&
    (!admittedByGrant || charged === 0) &&
    (!stopped || (remaining <= 30 && drawn === 0)) &&
    (drawn === 0 || remaining > 30)
  );
}

export const admitted = TLA.eventually(() => phase === 'running');

TLA.fair(deliver, draw, retire, nextRound);
