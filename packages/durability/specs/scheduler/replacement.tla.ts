import { SharedTimer } from '../../src/shared/timer.ts';

const earlierDelayMs = 1;
const laterDelayMs = 2;

let timer = new SharedTimer();
let nativeDeadline = 0;
let shouldRejectNextTimer = false;
let attempted = false;
let pending = false;
let rejected = false;

function installSingleSlotTimerHost(): void {
  Object.defineProperty(globalThis, 'performance', {
    value: { now: () => 0 },
  });

  Object.defineProperty(globalThis, 'clearTimeout', {
    value: (timerId: number | undefined) => {
      if (timerId === 1) {
        nativeDeadline = 0;
      }
    },
  });

  Object.defineProperty(globalThis, 'setTimeout', {
    value: (_callback: () => void, delay: number) => {
      if (shouldRejectNextTimer) {
        shouldRejectNextTimer = false;
        throw new Error('allocation failed');
      }

      if (nativeDeadline !== 0) {
        throw new Error('timer quota exhausted');
      }

      nativeDeadline = delay;

      return 1;
    },
  });
}

installSingleSlotTimerHost();

export function scheduleLater(): void {
  if (!pending) {
    timer.schedule(() => undefined, laterDelayMs);
    pending = true;
  }
}

export function failEarlier(): void {
  if (attempted) {
    return;
  }

  attempted = true;
  shouldRejectNextTimer = true;

  try {
    timer.schedule(() => undefined, earlierDelayMs);
  } catch (error) {
    rejected = error instanceof Error && error.message === 'allocation failed';
  }
}

export function preservesDeadline(): boolean {
  return nativeDeadline === (pending ? laterDelayMs : 0);
}

export function rejectsOnlyNewCallback(): boolean {
  return (!attempted || rejected) && timer.pendingCount === (pending ? 1 : 0);
}
