import { afterEach, expect, it, vi } from 'vitest';
import { Durability, DurabilityAlarms, type DurableMemoize } from '../index';
import { contextFor, FakeStorage } from '../test-fakes';

afterEach(() => {
  vi.useRealTimers();
});

it.each(['operation', 'named alarm'])(
  'rejects cached reads from a timed-out %s after retry begins',
  async (kind) => {
    vi.useFakeTimers();
    const context = contextFor(new FakeStorage());
    const retries = { maxAttempts: 2, delay: () => 15_000 };
    let finish!: () => void;

    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });

    const run = vi.fn<
      ({ memoize }: { memoize: DurableMemoize }) => Promise<void>
    >(() => pending);

    const jobs = new Durability({
      context,
      handlers: { work: run },
      attemptTimeoutMs: 100,
      retries,
    });

    const alarms = new DurabilityAlarms({
      context,
      handlers: { tick: run },
      methods: {
        tick: { attemptTimeoutMs: 100, retryTimeouts: true, retries },
      },
    });

    if (kind === 'operation') {
      await jobs.work({ id: 'job', payload: null });
    } else {
      await alarms.tick(Date.now() + 15_000);
      await vi.advanceTimersByTimeAsync(15_000);
    }

    const first = jobs.alarm();
    await vi.advanceTimersByTimeAsync(0);
    const original = run.mock.calls[0]![0].memoize;
    await original('prior', () => 'first');
    await vi.advanceTimersByTimeAsync(100);
    await first;
    await vi.advanceTimersByTimeAsync(15_000);
    const retry = jobs.alarm();
    await vi.advanceTimersByTimeAsync(0);

    const current = run.mock.calls[1]![0].memoize;
    const callback = vi.fn(() => 'unexpected');
    await expect(current('prior', callback)).resolves.toBe('first');
    await current('answer', () => 'second');
    await expect(original('answer', callback)).rejects.toThrow(/superseded/);
    await expect(original('missing', callback)).rejects.toThrow(/superseded/);
    expect(callback).not.toHaveBeenCalled();

    finish();
    await retry;
  }
);
