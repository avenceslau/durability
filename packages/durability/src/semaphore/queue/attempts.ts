import type { Engine } from '../../scheduler/index.js';
import { reportFailure } from '../../shared/errors.js';

export const maxDelayMs = 2 ** 31 - 1;

const fallbackRetryMs = 60_000;

export class QueueAttempts {
  constructor(
    private readonly engine: Pick<Engine, 'timer'>,
    readonly timeoutMs: number,
    private readonly delay: (attempt: number) => number
  ) {}

  retryDelay(attempt: number): number {
    try {
      const delay = Math.round(this.delay(attempt));

      if (Number.isSafeInteger(delay) && delay >= 0 && delay <= maxDelayMs) {
        return delay;
      }
    } catch (error) {
      reportFailure(
        'durability.semaphore_queue.retry_policy_failed',
        {},
        error
      );
    }

    return fallbackRetryMs;
  }

  deadline<T>(what: string, run: () => T | Promise<T>): Promise<T> {
    return this.engine.timer.withTimeout(
      Promise.resolve().then(run),
      this.timeoutMs,
      () => new Error(`Semaphore ${what} timed out after ${this.timeoutMs}ms`)
    );
  }
}
