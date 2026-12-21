import { afterEach, expect, it, vi } from 'vitest';
import { Durability, DurabilityAlarms, type DurableCall } from '../index';
import { contextFor, FakeStorage } from '../test-fakes';

afterEach(() => {
  vi.useRealTimers();
});

it('retries an operation even when its abort listener resolves the handler', async () => {
  vi.useFakeTimers();

  const jobs = new Durability({
    context: contextFor(new FakeStorage()),
    attemptTimeoutMs: 100,
    retries: { delay: () => 1_000, maxAttempts: 2 },
    handlers: {
      work({ attempt, signal }: DurableCall<null>) {
        if (attempt === 2) {
          return 'retried';
        }

        return new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => resolve('aborted'));
        });
      },
    },
  });

  await jobs.work({ id: 'job', payload: null });
  await vi.advanceTimersByTimeAsync(100);
  await expect(jobs.work.getResult('job')).resolves.toMatchObject({
    status: 'pending',
    attempt: 1,
    nextAttemptAt: Date.now() + 1_000,
  });

  await vi.advanceTimersByTimeAsync(1_000);
  await expect(jobs.work.getResult('job')).resolves.toEqual({
    status: 'completed',
    result: 'retried',
  });
});

it('fails a named alarm even when its abort listener resolves the handler', async () => {
  vi.useFakeTimers();
  const storage = new FakeStorage();

  const alarms = new DurabilityAlarms({
    context: contextFor(storage),
    attemptTimeoutMs: 100,
    handlers: {
      tick: ({ signal }) =>
        new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve());
        }),
    },
  });

  await alarms.tick(Date.now() + 15_000);
  await vi.advanceTimersByTimeAsync(15_000);
  const pass = alarms.alarm();
  await vi.advanceTimersByTimeAsync(100);
  await pass;

  expect(
    storage.sql
      .exec(
        "SELECT status, last_error_name FROM durability_alarms WHERE name = 'tick'"
      )
      .toArray()
  ).toEqual([
    { status: 'failed', last_error_name: 'DurableAlarmTimeoutError' },
  ]);
});
