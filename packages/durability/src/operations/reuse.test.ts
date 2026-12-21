import { afterEach, expect, it, vi } from 'vitest';
import { Durability, type DurableCall } from '../index';
import { contextFor, FakeStorage } from '../test-fakes';

afterEach(() => {
  vi.useRealTimers();
});

it('keeps a reused ID out of the live timer while its replacement runs', async () => {
  vi.useFakeTimers();
  const storage = new FakeStorage();
  let finishOld!: () => void;
  let finishNew!: () => void;

  const old = new Promise<void>((resolve) => {
    finishOld = resolve;
  });

  const replacement = new Promise<void>((resolve) => {
    finishNew = resolve;
  });

  const work = vi.fn(({ payload }: DurableCall<string>) =>
    payload === 'old' ? old : replacement
  );

  const jobs = new Durability({
    context: contextFor(storage),
    alarmConcurrency: 2,
    liveTimers: true,
    handlers: { work },
  });

  await jobs.work({ id: 'same', payload: 'old' });
  await vi.advanceTimersByTimeAsync(1);
  await jobs.purgeBefore(Date.now());
  await jobs.work({ id: 'same', payload: 'new' });
  await vi.advanceTimersByTimeAsync(1);
  expect(work).toHaveBeenCalledTimes(2);

  const queries = vi.spyOn(storage.sql, 'exec');
  finishOld();
  await vi.advanceTimersByTimeAsync(10);
  expect(
    queries.mock.calls.some(([query]) =>
      query.includes('SELECT id FROM durability_calls')
    )
  ).toBe(false);

  finishNew();
  await vi.advanceTimersByTimeAsync(1);
  await expect(jobs.work.getResult('same')).resolves.toMatchObject({
    status: 'completed',
  });
});
