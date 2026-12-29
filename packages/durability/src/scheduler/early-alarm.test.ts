import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DurabilityAlarms } from '../index';
import { contextFor, FakeStorage } from '../test-fakes';

const alarmMinDelayMs = 15_000;
const hourMs = 3_600_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
});

afterEach(() => {
  vi.useRealTimers();
});

const setup = (liveTimers = false) => {
  const storage = new FakeStorage();
  const ranAt: number[] = [];

  const alarms = new DurabilityAlarms({
    context: contextFor(storage),
    alarmMinDelayMs,
    liveTimers,
    handlers: {
      remind: async () => {
        ranAt.push(Date.now());
      },
    },
  });

  return { storage, alarms, ranAt };
};

describe('early alarm timer', () => {
  it('stops after one empty run when the cancellation commits', async () => {
    const { storage, alarms, ranAt } = setup();
    await alarms.remind(Date.now() + 1_000);
    await alarms.remind.cancel();

    await vi.advanceTimersByTimeAsync(1_000);

    expect(ranAt).toEqual([]);
    expect(storage.alarmAt).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('moves to the later time when the postponement commits', async () => {
    const { alarms, ranAt } = setup();
    const due = Date.now() + 1_000;
    await alarms.remind(due);
    await alarms.remind(due + 5_000);

    await vi.advanceTimersByTimeAsync(6_000);

    expect(ranAt).toEqual([due + 5_000]);
  });

  it('does not keep a cancelled live timer beyond the fallback delay', async () => {
    const { alarms } = setup(true);
    await alarms.remind(Date.now() + hourMs);
    expect(vi.getTimerCount()).toBe(1);

    await alarms.remind.cancel();

    expect(vi.getTimerCount()).toBe(0);
  });
});
