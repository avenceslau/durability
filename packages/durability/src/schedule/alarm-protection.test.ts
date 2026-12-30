import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  DurabilitySchedule,
  type DurabilityScheduleConfig,
} from '../experimental.ts';
import { DurabilityScheduler } from '../index.ts';
import { contextFor, FakeStorage } from '../test-fakes.ts';

const minute = 60_000;
const hour = 60 * minute;
const start = 100_000;
const ticks = [start + minute, start + 2 * minute, start + 2 * minute + hour];
const minAlarmDelayMs = 15_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function failSecondTickDuringFirstRun(onOutcome?: () => void) {
  const storage = new FakeStorage();
  const run = vi.fn(() => new Promise<void>(() => undefined));

  const config: DurabilityScheduleConfig = {
    context: contextFor(storage),
    nextOccurrence: (_expression, after) => ticks.find((tick) => tick > after),
    run,
  };

  if (onOutcome !== undefined) {
    config.onOutcome = onOutcome;
  }

  const schedule = new DurabilitySchedule(config);

  await schedule.set({ expression: 'ticks', version: 1 });
  await vi.advanceTimersByTimeAsync(minute);
  storage.alarmAt = null;
  const alarm = schedule.alarm();
  await vi.advanceTimersByTimeAsync(minute - 1);

  vi.spyOn(storage, 'getAlarm').mockRejectedValueOnce(
    new Error('storage failed')
  );
  await vi.advanceTimersByTimeAsync(1);
  await alarm;
  expect(run).toHaveBeenCalledTimes(1);
  expect(storage.alarmAt).toBe(Date.now() + minAlarmDelayMs);

  return { storage, schedule };
}

it.each([
  { mode: 'with onOutcome', onOutcome: () => undefined },
  { mode: 'without onOutcome', onOutcome: undefined },
])(
  'keeps the fallback alarm close through set() while the first run continues, $mode',
  async ({ onOutcome }) => {
    const { storage, schedule } = await failSecondTickDuringFirstRun(onOutcome);

    await schedule.set({ expression: 'ticks', version: 2 });

    expect(storage.alarmAt).toBeLessThanOrEqual(Date.now() + minAlarmDelayMs);
  }
);

it.each([
  { mode: 'with onOutcome', onOutcome: () => undefined },
  { mode: 'without onOutcome', onOutcome: undefined },
])(
  'keeps the fallback alarm close when the tick is retried a second later, $mode',
  async ({ onOutcome }) => {
    const { storage } = await failSecondTickDuringFirstRun(onOutcome);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(storage.alarmAt).toBeLessThanOrEqual(Date.now() + minAlarmDelayMs);
  }
);

const nearTick = start + 5_000;
const farTick = nearTick + hour;

async function startRunFromTimer() {
  const storage = new FakeStorage();
  const run = vi.fn(() => new Promise<void>(() => undefined));

  const schedule = new DurabilitySchedule({
    context: contextFor(storage),
    nextOccurrence: (_expression, after) =>
      [nearTick, farTick].find((tick) => tick > after),
    run,
  });

  await schedule.set({ expression: 'ticks', version: 1 });
  await vi.advanceTimersByTimeAsync(nearTick - start);
  expect(run).toHaveBeenCalledTimes(1);

  return { storage, schedule };
}

it('leaves the alarm on the next tick for a run only the in-memory timer started', async () => {
  const { storage } = await startRunFromTimer();

  expect(storage.alarmAt).toBe(farTick);
});

it('keeps the handoff alarm of a run the in-memory timer started', async () => {
  const { storage, schedule } = await startRunFromTimer();
  await vi.advanceTimersByTimeAsync(14 * minute);
  const handoffAlarm = Date.now() + minAlarmDelayMs;
  expect(storage.alarmAt).toBe(handoffAlarm);

  await schedule.set({ expression: 'ticks', version: 2 });

  expect(storage.alarmAt).toBe(handoffAlarm);
});

it('keeps the fallback alarm close for one busy channel while another is idle', async () => {
  const storage = new FakeStorage();
  const scheduler = new DurabilityScheduler({ context: contextFor(storage) });

  const scheduleFor = (channel: string, at: number[]) =>
    new DurabilitySchedule({
      scheduler,
      channel,
      nextOccurrence: (_expression, after) => at.find((tick) => tick > after),
      run: () => new Promise<void>(() => undefined),
    });

  const busy = scheduleFor('busy', ticks);
  const idle = scheduleFor('idle', [start + 2 * hour]);
  await busy.set({ expression: 'ticks', version: 1 });
  await idle.set({ expression: 'ticks', version: 1 });
  await vi.advanceTimersByTimeAsync(minute);
  storage.alarmAt = null;
  const alarm = scheduler.alarm();
  await vi.advanceTimersByTimeAsync(minute - 1);
  vi.spyOn(storage, 'getAlarm').mockRejectedValueOnce(
    new Error('storage failed')
  );
  await vi.advanceTimersByTimeAsync(1);
  await alarm;

  await vi.advanceTimersByTimeAsync(1_000);

  expect(storage.alarmAt).toBeLessThanOrEqual(Date.now() + minAlarmDelayMs);
});
