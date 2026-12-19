import { SharedTimer } from '../../src/shared-timer.ts';

let timer = new SharedTimer();
let nativeDeadline = 0;
let rejectNext = false;
let attempted = false;
let pending = false;
let rejected = false;

// Only the host clock and one native timer slot are simulated.
Object.defineProperty(globalThis, 'performance', {
  value: { now: () => 0 },
});

Object.defineProperty(globalThis, 'clearTimeout', {
  value: (handle: number | undefined) => {
    if (handle === 1) {
      nativeDeadline = 0;
    }
  },
});

Object.defineProperty(globalThis, 'setTimeout', {
  value: (_callback: () => void, delay: number) => {
    if (rejectNext) {
      rejectNext = false;
      throw new Error('allocation failed');
    }

    if (nativeDeadline !== 0) {
      throw new Error('timer quota exhausted');
    }

    nativeDeadline = delay;

    return 1;
  },
});

export function scheduleLater(): void {
  if (!pending) {
    timer.schedule(() => undefined, 2);
    pending = true;
  }
}

export function failEarlier(): void {
  if (attempted) {
    return;
  }

  attempted = true;
  rejectNext = true;

  try {
    timer.schedule(() => undefined, 1);
  } catch (error) {
    rejected = error instanceof Error && error.message === 'allocation failed';
  }
}

export function preservesDeadline(): boolean {
  return nativeDeadline === (pending ? 2 : 0);
}

export function rejectsOnlyNewCallback(): boolean {
  return (!attempted || rejected) && timer.pendingCount === (pending ? 1 : 0);
}
