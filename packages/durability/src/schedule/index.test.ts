import { afterEach, describe, expect, it, vi } from 'vitest';
import { DurabilityScheduler } from '../index';
import {
  DurabilitySchedule,
  type DurabilityScheduleConfig,
  type DurabilityScheduleEvent,
  type ScheduledOutcomeDelivery,
  type ScheduleDefinition,
  type ScheduledRunContext,
  type ScheduledRunOutcome,
} from '../experimental';
import { contextFor, FakeStorage } from '../test-fakes';

type Overrides = Partial<
  Pick<
    DurabilityScheduleConfig,
    | 'channel'
    | 'nextOccurrence'
    | 'run'
    | 'onOutcome'
    | 'maxConcurrentRuns'
    | 'runTimeoutMs'
    | 'onLifecycleEvent'
    | 'outcomeTimeoutMs'
    | 'outcomeRetries'
  >
> & { context?: ReturnType<typeof contextFor>; reportsOutcomes?: boolean };

const every = (expression: string, after: number): number => {
  const interval = Number(expression);

  return (Math.floor(after / interval) + 1) * interval;
};

/** One object instance; share it between helpers of that instance. */
const objectContext = (storage: FakeStorage) => ({
  ...contextFor(storage),
  waitUntil: () => undefined,
  id: 'object',
});

const setup = (
  { reportsOutcomes = true, ...overrides }: Overrides = {},
  storage = new FakeStorage(),
  alarmHandoffMs?: number
) => {
  const outcomes: Array<[ScheduledOutcomeDelivery, ScheduledRunOutcome]> = [];
  const events: DurabilityScheduleEvent[] = [];

  const config: DurabilityScheduleConfig = {
    context: objectContext(storage),
    alarmMinDelayMs: 1_000,
    nextOccurrence: every,
    run: async () => undefined,
    onOutcome: (run, outcome) => {
      outcomes.push([run, outcome]);
    },
    onLifecycleEvent: (event) => {
      events.push(event);
    },
    ...overrides,
  };

  if (alarmHandoffMs !== undefined) {
    config.alarmHandoffMs = alarmHandoffMs;
  }

  if (!reportsOutcomes) {
    delete config.onOutcome;
  }

  const schedule = new DurabilitySchedule(config);

  return { storage, schedule, outcomes, events };
};

type RunRow = {
  scheduled_time: number;
  state: string;
  attempt: number;
};

const runRows = (storage: FakeStorage): RunRow[] =>
  storage.sql
    .exec<RunRow>(
      `SELECT scheduled_time, state, attempt FROM durability_schedule_runs
       ORDER BY scheduled_time`
    )
    .toArray();

const totalChanges = (storage: FakeStorage): number =>
  Number(storage.sql.exec('SELECT total_changes() AS n').toArray()[0]?.['n']);

/** Runs that stay in flight until released by scheduled time. */
const gatedRuns = () => {
  const releases = new Map<number, () => void>();

  const run = vi.fn(
    ({ scheduledTime }: ScheduledRunContext) =>
      new Promise<void>((resolve) => {
        releases.set(scheduledTime, resolve);
      })
  );

  const release = (scheduledTime: number) => releases.get(scheduledTime)?.();

  return { run, release };
};

const deferred = () => {
  let resolve!: () => void;

  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });

  return { promise, resolve };
};

const isSettled = (promise: Promise<unknown>) => {
  let settled = false;
  void promise.finally(() => {
    settled = true;
  });

  return () => settled;
};

const start = () => {
  vi.useFakeTimers();
  vi.setSystemTime(10_500);
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const queuedStorageBeforeRecovery = async (maxConcurrentRuns: number) => {
  start();
  const { run } = gatedRuns();
  const first = setup({ run, maxConcurrentRuns });
  await first.schedule.set({ expression: '1000', version: 1 });
  vi.setSystemTime(11_000);
  void first.schedule.alarm();
  await vi.advanceTimersByTimeAsync(maxConcurrentRuns * 1_000);

  return first.storage;
};

const startTimedOutRun = async (options: {
  gateAllRuns: boolean;
  advanceMs: number;
}) => {
  start();
  const { run: gatedRun, release } = gatedRuns();
  const starts: number[] = [];

  const { schedule, storage } = setup({
    maxConcurrentRuns: 1,
    runTimeoutMs: 100,
    run: async (context) => {
      starts.push(context.scheduledTime);

      if (options.gateAllRuns || context.scheduledTime === 11_000) {
        await gatedRun(context);
      }
    },
  });

  await schedule.set({ expression: '1000', version: 1 });
  vi.setSystemTime(11_000);
  const pass = schedule.alarm();
  const passSettled = isSettled(pass);
  await vi.advanceTimersByTimeAsync(options.advanceMs);

  return {
    schedule,
    storage,
    starts,
    release,
    pass,
    passSettled,
  };
};

describe('DurabilitySchedule', () => {
  it('stores newer versions, ignores older ones, and repairs a lost alarm on the same version', async () => {
    start();
    const { storage, schedule } = setup();

    expect(await schedule.set({ expression: '1000', version: 2 })).toBe(true);
    expect(schedule.get()).toEqual({
      expression: '1000',
      version: 2,
      jitterMs: 0,
      nextAt: 11_000,
    });
    expect(storage.alarmAt).toBe(11_500);

    expect(await schedule.set({ expression: '5000', version: 1 })).toBe(false);
    expect(schedule.get()?.expression).toBe('1000');

    storage.alarmAt = null;
    expect(await schedule.set({ expression: '5000', version: 2 })).toBe(false);
    expect(schedule.get()?.expression).toBe('1000');
    expect(storage.alarmAt).toBe(11_500);
  });

  it('does not replay an acknowledged tick when a new version increases jitter', async () => {
    start();
    const { schedule, storage, outcomes } = setup();
    await schedule.set({ expression: '1000', version: 1 });
    vi.setSystemTime(11_000);
    await schedule.alarm();
    expect(outcomes).toHaveLength(1);
    expect(runRows(storage)).toEqual([]);

    await schedule.cancel(2);
    await schedule.set({ expression: '1000', version: 3, jitterMs: 500 });
    const restarted = setup({}, storage);
    await restarted.schedule.reschedule();
    vi.setSystemTime(11_500);
    await restarted.schedule.alarm();
    expect(restarted.outcomes).toEqual([]);
    expect(restarted.schedule.get()?.nextAt).toBe(12_000);
  });

  it('rejects unsafe jittered deadlines before committing a version', async () => {
    start();

    const { schedule } = setup({
      nextOccurrence: () => Number.MAX_SAFE_INTEGER,
    });

    await expect(
      schedule.set({ expression: 'far', version: 1, jitterMs: 1 })
    ).rejects.toThrow(RangeError);
    expect(schedule.get()).toBeUndefined();
  });

  it('starts queued runs before a newly due tick on recovery', async () => {
    const storage = await queuedStorageBeforeRecovery(1);
    expect(runRows(storage)).toEqual([
      { scheduled_time: 11_000, state: 'running', attempt: 0 },
      { scheduled_time: 12_000, state: 'queued', attempt: 0 },
    ]);

    vi.setSystemTime(13_000);
    const starts: number[] = [];

    const restarted = setup(
      {
        maxConcurrentRuns: 1,
        run: ({ scheduledTime }) => {
          starts.push(scheduledTime);
        },
      },
      storage
    );

    await restarted.schedule.alarm();
    expect(starts).toEqual([12_000, 13_000]);
  });

  it('starts a newly due tick directly when recovery drains the queue into free slots', async () => {
    const storage = await queuedStorageBeforeRecovery(2);
    expect(runRows(storage)).toEqual([
      { scheduled_time: 11_000, state: 'running', attempt: 0 },
      { scheduled_time: 12_000, state: 'running', attempt: 0 },
      { scheduled_time: 13_000, state: 'queued', attempt: 0 },
    ]);

    vi.setSystemTime(14_000);
    const starts: number[] = [];
    const dueEvents: Array<{ scheduledTime: number; queued: boolean }> = [];

    const restarted = setup(
      {
        maxConcurrentRuns: 2,
        run: ({ scheduledTime }) => {
          starts.push(scheduledTime);
        },
        onLifecycleEvent: (event) => {
          if (event.type === 'due') {
            dueEvents.push({
              scheduledTime: event.scheduledTime,
              queued: event.queued,
            });
          }
        },
      },
      storage
    );

    await restarted.schedule.alarm();
    expect(starts).toEqual([13_000, 14_000]);
    expect(dueEvents).toEqual([{ scheduledTime: 14_000, queued: false }]);
  });

  it('keeps queued order when a timed-out run frees its slot while a tick transaction is waiting', async () => {
    const timedOut = await startTimedOutRun({
      gateAllRuns: false,
      advanceMs: 1_000,
    });

    expect(runRows(timedOut.storage)).toEqual([
      {
        scheduled_time: 12_000,
        state: 'queued',
        attempt: 0,
      },
    ]);

    const barrier = deferred();
    timedOut.storage.transactionCommitBarrier = barrier.promise;
    const blocker = timedOut.storage.transaction(async () => undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    timedOut.release(11_000);
    await vi.advanceTimersByTimeAsync(0);
    barrier.resolve();
    delete timedOut.storage.transactionCommitBarrier;
    await blocker;
    await timedOut.pass;
    expect(timedOut.starts).toEqual([11_000, 12_000, 13_000]);
  });

  it.each(['tick', 'cancel'] as const)(
    'keeps the alarm loop open when the last slot frees during a %s',
    async (race) => {
      const timedOut = await startTimedOutRun({
        gateAllRuns: true,
        advanceMs: race === 'cancel' ? 1_000 : 100,
      });

      const firstBarrier = deferred();
      timedOut.storage.transactionCommitBarrier = firstBarrier.promise;

      const cancel =
        race === 'cancel' ? timedOut.schedule.cancel(2) : undefined;

      await vi.advanceTimersByTimeAsync(race === 'cancel' ? 1_000 : 900);
      const secondBarrier = deferred();

      const blocker = timedOut.storage.transaction(async () => {
        await secondBarrier.promise;
      });

      timedOut.release(11_000);
      await vi.advanceTimersByTimeAsync(0);
      firstBarrier.resolve();
      delete timedOut.storage.transactionCommitBarrier;
      await cancel;
      await vi.advanceTimersByTimeAsync(0);
      expect(timedOut.passSettled()).toBe(false);

      secondBarrier.resolve();
      await blocker;
      await vi.advanceTimersByTimeAsync(0);
      expect(timedOut.starts).toEqual([11_000, 12_000]);
      expect(timedOut.passSettled()).toBe(false);

      timedOut.release(12_000);
      await timedOut.pass;
      expect(runRows(timedOut.storage)).toEqual([]);
    }
  );

  it('keeps lifecycle edits out of the first outcome and its durable retry', async () => {
    start();

    const onOutcome = vi
      .fn<NonNullable<DurabilityScheduleConfig['onOutcome']>>()
      .mockRejectedValueOnce(new Error('retry'));

    const editedMessages: string[] = [];

    const { schedule } = setup({
      run: () => {
        throw new Error('original');
      },
      onLifecycleEvent: (event) => {
        if (event.type === 'settled' && event.error) {
          event.error.message = 'edited';
          editedMessages.push(event.error.message);
        }
      },
      onOutcome,
      outcomeRetries: { delay: () => 0 },
    });

    await schedule.set({ expression: '1000', version: 1 });
    vi.setSystemTime(11_000);
    await schedule.alarm();
    await schedule.alarm();
    expect(editedMessages).toEqual(['edited']);
    expect(onOutcome.mock.calls.map(([, outcome]) => outcome)).toEqual([
      { status: 'errored', error: { name: 'Error', message: 'original' } },
      { status: 'errored', error: { name: 'Error', message: 'original' } },
    ]);
  });

  it('arms an outcome retry before the next tick while the timed-out run still holds its slot', async () => {
    start();
    const { run, release } = gatedRuns();

    const { schedule, storage } = setup({
      run,
      runTimeoutMs: 100,
      onOutcome: vi
        .fn<NonNullable<DurabilityScheduleConfig['onOutcome']>>()
        .mockRejectedValueOnce(new Error('retry')),
      outcomeRetries: { delay: () => 2_000 },
    });

    await schedule.set({ expression: '10000', version: 1 });
    vi.setSystemTime(20_000);
    const pass = schedule.alarm();
    await vi.advanceTimersByTimeAsync(100);
    expect(storage.alarmAt).toBe(22_100);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(runRows(storage)).toEqual([]);
    release(20_000);
    await pass;
  });

  it('runs a tick once, reports it, and keeps nothing afterwards', async () => {
    start();

    const run = vi.fn<(run: ScheduledRunContext) => Promise<void>>(
      async () => undefined
    );

    const { storage, schedule, outcomes, events } = setup({ run });
    await schedule.set({ expression: '1000', version: 1 });

    vi.setSystemTime(11_000);
    await schedule.alarm();

    expect(run).toHaveBeenCalledExactlyOnceWith({
      scheduledTime: 11_000,
      dueAt: 11_000,
      idempotencyKey: 'object:11000',
      signal: expect.any(AbortSignal),
    });
    expect(outcomes).toEqual([
      [
        {
          scheduledTime: 11_000,
          dueAt: 11_000,
          idempotencyKey: 'object:11000',
          attempt: 1,
        },
        { status: 'complete' },
      ],
    ]);
    expect(runRows(storage)).toEqual([]);
    expect(schedule.get()?.nextAt).toBe(12_000);
    expect(events.map((event) => event.type)).toEqual([
      'due',
      'started',
      'settled',
    ]);

    // A replayed alarm cannot fire the same tick again: the cursor moved.
    await schedule.alarm();
    expect(run).toHaveBeenCalledOnce();
  });

  it('writes four rows per run', async () => {
    start();
    const { storage, schedule, outcomes } = setup();
    await schedule.set({ expression: '1000', version: 1 });
    const before = totalChanges(storage);

    for (const time of [11_000, 12_000, 13_000]) {
      vi.setSystemTime(time);
      // eslint-disable-next-line no-await-in-loop
      await schedule.alarm();
    }

    expect(outcomes).toHaveLength(3);
    expect((totalChanges(storage) - before) / 3).toBe(4);
  });

  it('arms the physical alarm once per run in the steady state', async () => {
    start();

    const { storage, schedule, outcomes } = setup({
      run: () => new Promise((resolve) => setTimeout(resolve, 100)),
    });

    await schedule.set({ expression: '5000', version: 1 });
    const setAlarm = vi.spyOn(storage, 'setAlarm');

    for (const time of [15_000, 20_000, 25_000]) {
      vi.setSystemTime(time);
      // The platform clears a firing alarm before invoking the handler.
      storage.alarmAt = null;
      const pass = schedule.alarm();
      // eslint-disable-next-line no-await-in-loop
      await vi.advanceTimersByTimeAsync(100);
      // eslint-disable-next-line no-await-in-loop
      await pass;
      expect(storage.alarmAt).toBe(time + 5_000);
    }

    expect(outcomes).toHaveLength(3);
    expect(setAlarm).toHaveBeenCalledTimes(3);
  });

  it('commits neither the run nor the cursor when nextOccurrence fails', async () => {
    start();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const nextOccurrence = vi.fn(every);
    const run = vi.fn(async () => undefined);
    const { storage, schedule } = setup({ nextOccurrence, run });
    await schedule.set({ expression: '1000', version: 1 });

    nextOccurrence.mockImplementationOnce(() => {
      throw new Error('parser broke');
    });
    vi.setSystemTime(11_000);
    await schedule.alarm();
    expect(run).not.toHaveBeenCalled();
    expect(runRows(storage)).toEqual([]);
    expect(schedule.get()?.nextAt).toBe(11_000);
    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'durability.alarm.failed' })
    );

    await schedule.alarm();
    expect(run).toHaveBeenCalledOnce();
    expect(schedule.get()?.nextAt).toBe(12_000);
  });

  it('collapses missed ticks into one run for the earliest missed time', async () => {
    start();
    const { schedule, outcomes } = setup();
    await schedule.set({ expression: '1000', version: 1 });

    vi.setSystemTime(15_500);
    await schedule.alarm();

    expect(outcomes.map(([run]) => run.scheduledTime)).toEqual([11_000]);
    expect(schedule.get()?.nextAt).toBe(16_000);
  });

  it('overlaps runs up to maxConcurrentRuns, queues the rest, and holds the alarm until they finish', async () => {
    start();
    const { run, release } = gatedRuns();

    const { storage, schedule, outcomes, events } = setup({
      run,
      maxConcurrentRuns: 2,
    });

    await schedule.set({ expression: '1000', version: 1 });

    vi.setSystemTime(11_000);
    const pass = schedule.alarm();
    const passSettled = isSettled(pass);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledOnce();

    // Later ticks fire on time while the first run is still in flight.
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run.mock.calls.map(([call]) => call.scheduledTime)).toEqual([
      11_000, 12_000,
    ]);
    expect(runRows(storage)).toEqual([
      { scheduled_time: 11_000, state: 'running', attempt: 0 },
      { scheduled_time: 12_000, state: 'running', attempt: 0 },
      { scheduled_time: 13_000, state: 'queued', attempt: 0 },
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'due',
        scheduledTime: 13_000,
        queued: true,
      })
    );
    expect(passSettled()).toBe(false);

    release(11_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(3);
    expect(outcomes.map(([delivery]) => delivery.scheduledTime)).toEqual([
      11_000,
    ]);

    await schedule.cancel();
    release(12_000);
    release(13_000);
    await vi.advanceTimersByTimeAsync(0);
    await pass;
    expect(outcomes.map(([delivery]) => delivery.scheduledTime)).toEqual([
      11_000, 12_000, 13_000,
    ]);
    expect(runRows(storage)).toEqual([]);
  });

  it('hands off before the alarm wall-time limit and rejoins from the next alarm', async () => {
    start();
    const { run, release } = gatedRuns();

    const { storage, schedule, outcomes } = setup(
      { run },
      new FakeStorage(),
      100
    );

    await schedule.set({ expression: '1000', version: 1 });

    // The platform clears a firing alarm before invoking the handler.
    vi.setSystemTime(11_000);
    storage.alarmAt = null;
    const first = schedule.alarm();
    await vi.advanceTimersByTimeAsync(100);
    await first;
    expect(storage.alarmAt).toBe(12_000);

    vi.setSystemTime(12_000);
    storage.alarmAt = null;
    const second = schedule.alarm();
    const secondSettled = isSettled(second);
    await vi.advanceTimersByTimeAsync(50);
    expect(run.mock.calls.map(([call]) => call.scheduledTime)).toEqual([
      11_000, 12_000,
    ]);
    expect(secondSettled()).toBe(false);

    await schedule.cancel();
    release(11_000);
    release(12_000);
    await vi.advanceTimersByTimeAsync(0);
    await second;
    expect(outcomes).toHaveLength(2);
  });

  type Fixture = ReturnType<typeof setup> & {
    release: (scheduledTime: number) => void;
  };

  const handOverAlarm = async (expression: string): Promise<Fixture> => {
    start();
    const { run, release } = gatedRuns();
    const fixture = setup({ run }, new FakeStorage(), 5_000);
    const { storage, schedule } = fixture;
    await schedule.set({ expression, version: 1 });

    vi.setSystemTime(schedule.get()?.nextAt ?? 0);
    storage.alarmAt = null;
    const pass = schedule.alarm();
    await vi.advanceTimersByTimeAsync(5_000);
    await pass;

    return { ...fixture, release };
  };

  it.each([
    {
      event: 'a tick due at the handover',
      expression: '5000',
      act: () => vi.advanceTimersByTimeAsync(0),
    },
    {
      event: 'a tick due just after it',
      expression: '5500',
      act: () => vi.advanceTimersByTimeAsync(500),
    },
    {
      event: 'one of two runs settling',
      expression: '4000',
      act: ({ release }: Fixture) => {
        release(12_000);

        return vi.advanceTimersByTimeAsync(0);
      },
    },
    {
      event: 'set() with a new version',
      expression: '60000',
      act: ({ schedule }: Fixture) =>
        schedule.set({ expression: '90000', version: 2 }),
    },
    {
      event: 'reschedule()',
      expression: '60000',
      act: ({ schedule }: Fixture) => schedule.reschedule(),
    },
  ])(
    'keeps the handover alarm close through $event',
    async ({ expression, act }) => {
      const fixture = await handOverAlarm(expression);
      const handedOverAt = Date.now();

      await act(fixture);

      expect(fixture.storage.alarmAt).toBeLessThanOrEqual(handedOverAt + 1_000);
      expect(runRows(fixture.storage)).toContainEqual(
        expect.objectContaining({ state: 'running' })
      );
    }
  );

  it('moves the alarm back to the next tick once the next alarm joins', async () => {
    const { storage, schedule, release, outcomes } =
      await handOverAlarm('60000');

    const setAlarm = vi.spyOn(storage, 'setAlarm');
    await schedule.reschedule();
    expect(storage.alarmAt).toBe(66_000);

    await vi.advanceTimersByTimeAsync(1_000);
    storage.alarmAt = null;
    const joined = schedule.alarm();
    await schedule.reschedule();
    expect(storage.alarmAt).toBe(120_000);

    release(60_000);
    await vi.advanceTimersByTimeAsync(0);
    await joined;
    expect(outcomes).toHaveLength(1);
    expect(runRows(storage)).toEqual([]);
    expect(storage.alarmAt).toBe(120_000);
    expect(setAlarm).toHaveBeenCalledExactlyOnceWith(120_000);
  });

  it('keeps a timed-out run in its slot until the handler settles', async () => {
    start();
    let finish: (() => void) | undefined;
    const signals: AbortSignal[] = [];

    const run = vi.fn(
      ({ signal }: ScheduledRunContext) =>
        new Promise<void>((resolve) => {
          signals.push(signal);
          finish = resolve;
        })
    );

    const { storage, schedule, outcomes } = setup({
      run,
      runTimeoutMs: 100,
      maxConcurrentRuns: 1,
    });

    await schedule.set({ expression: '1000', version: 1 });

    vi.setSystemTime(11_000);
    const pass = schedule.alarm();
    await vi.advanceTimersByTimeAsync(100);
    expect(signals[0]?.aborted).toBe(true);
    expect(outcomes).toEqual([
      [
        expect.objectContaining({ scheduledTime: 11_000 }),
        {
          status: 'errored',
          error: {
            name: 'ScheduledRunTimeoutError',
            message: 'Scheduled run timed out after 100ms',
          },
        },
      ],
    ]);

    await vi.advanceTimersByTimeAsync(900);
    expect(runRows(storage)).toEqual([
      { scheduled_time: 12_000, state: 'queued', attempt: 0 },
    ]);

    await schedule.cancel();
    finish?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);
    finish?.();
    await vi.advanceTimersByTimeAsync(0);
    await pass;
    expect(runRows(storage)).toEqual([]);
  });

  it('reports a run left running by a previous instance as errored instead of re-running it', async () => {
    start();
    const storage = new FakeStorage();
    const first = setup({ run: () => new Promise(() => undefined) }, storage);
    await first.schedule.set({ expression: '1000', version: 1 });
    vi.setSystemTime(11_000);
    void first.schedule.alarm();
    await vi.advanceTimersByTimeAsync(0);
    expect(runRows(storage)).toEqual([
      { scheduled_time: 11_000, state: 'running', attempt: 0 },
    ]);

    const run = vi.fn(async () => undefined);
    const second = setup({ run }, storage);
    await second.schedule.alarm();

    expect(run).not.toHaveBeenCalled();
    expect(second.outcomes).toEqual([
      [
        {
          scheduledTime: 11_000,
          dueAt: 11_000,
          idempotencyKey: 'object:11000',
          attempt: 1,
        },
        {
          status: 'errored',
          error: {
            name: 'ScheduledRunInterruptedError',
            message:
              'Scheduled run was interrupted before it reported an outcome',
          },
        },
      ],
    ]);
    expect(runRows(storage)).toEqual([]);
  });

  it('does not deliver an outcome while its transaction is still pending', async () => {
    start();
    const { run, release } = gatedRuns();
    const { schedule, storage, outcomes } = setup({ run });
    await schedule.set({ expression: '1000', version: 1 });
    vi.setSystemTime(11_000);
    const pass = schedule.alarm();
    await vi.advanceTimersByTimeAsync(0);

    const commit = deferred();
    storage.transactionCommitBarrier = commit.promise;
    release(11_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(outcomes).toEqual([]);

    commit.resolve();
    await vi.advanceTimersByTimeAsync(0);
    release(12_000);
    await pass;
    expect(outcomes.map(([delivery]) => delivery.scheduledTime)).toEqual([
      11_000, 12_000,
    ]);
  });

  it.each([
    { operation: 'acknowledgement', firstOutcome: () => undefined },
    {
      operation: 'retry',
      firstOutcome: () => {
        throw new Error('sink failed');
      },
    },
  ])(
    'redelivers after a rolled-back $operation while the timed-out handler is still running',
    async ({ firstOutcome }) => {
      start();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const storage = new FakeStorage();
      const { run, release } = gatedRuns();

      const onOutcome = vi
        .fn<NonNullable<DurabilityScheduleConfig['onOutcome']>>()
        .mockImplementationOnce(() => {
          vi.spyOn(storage, 'getAlarm').mockRejectedValueOnce(
            new Error('rollback')
          );

          return firstOutcome();
        });

      const { schedule } = setup(
        {
          run,
          onOutcome,
          runTimeoutMs: 100,
          maxConcurrentRuns: 1,
        },
        storage
      );

      await schedule.set({ expression: '1000', version: 1 });
      vi.setSystemTime(11_000);
      const pass = schedule.alarm();
      await vi.advanceTimersByTimeAsync(100);
      expect(
        onOutcome.mock.calls.map(([delivery]) => delivery.attempt)
      ).toEqual([1, 1]);
      expect(runRows(storage)).toEqual([]);
      expect(run).toHaveBeenCalledTimes(1);
      release(11_000);
      await pass;
    }
  );

  it('ignores a late acknowledgement after an outcome timeout', async () => {
    start();
    const first = deferred();

    const onOutcome = vi
      .fn<NonNullable<DurabilityScheduleConfig['onOutcome']>>()
      .mockReturnValueOnce(first.promise);

    const { schedule, storage } = setup({
      onOutcome,
      outcomeTimeoutMs: 100,
      outcomeRetries: { delay: () => 500 },
    });

    await schedule.set({ expression: '1000', version: 1 });
    vi.setSystemTime(11_000);
    const pass = schedule.alarm();
    await vi.advanceTimersByTimeAsync(100);
    await pass;
    first.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(runRows(storage)).toEqual([
      { scheduled_time: 11_000, state: 'complete', attempt: 1 },
    ]);
    vi.setSystemTime(11_600);
    await schedule.alarm();
    expect(onOutcome.mock.calls.map(([run]) => run.attempt)).toEqual([1, 2]);
    expect(runRows(storage)).toEqual([]);
  });

  it('retries a failed outcome delivery durably until it is acknowledged', async () => {
    start();

    const onOutcome = vi
      .fn<NonNullable<DurabilityScheduleConfig['onOutcome']>>()
      .mockRejectedValueOnce(new Error('sink down'))
      .mockResolvedValue(undefined);

    const { storage, schedule, events } = setup({
      nextOccurrence: (_expression, after) =>
        after < 11_000 ? 11_000 : undefined,
      onOutcome,
      outcomeRetries: { delay: () => 500 },
    });

    await schedule.set({ expression: 'once', version: 1 });

    vi.setSystemTime(11_000);
    await schedule.alarm();
    expect(runRows(storage)).toEqual([
      { scheduled_time: 11_000, state: 'complete', attempt: 1 },
    ]);
    expect(storage.alarmAt).not.toBeNull();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'outcome_retry',
        attempt: 1,
        nextAttemptAt: 11_500,
        error: { name: 'Error', message: 'sink down' },
      })
    );

    vi.setSystemTime(11_500);
    await schedule.alarm();
    expect(onOutcome.mock.calls.map(([run]) => run.attempt)).toEqual([1, 2]);
    expect(runRows(storage)).toEqual([]);
  });

  it('dead-letters an outcome after maxAttempts deliveries', async () => {
    start();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const onOutcome = vi
      .fn<NonNullable<DurabilityScheduleConfig['onOutcome']>>()
      .mockRejectedValue(new Error('sink down'));

    const { storage, schedule, events } = setup({
      nextOccurrence: (_expression, after) =>
        after < 11_000 ? 11_000 : undefined,
      onOutcome,
      outcomeRetries: { maxAttempts: 2, delay: () => 0 },
    });

    await schedule.set({ expression: 'once', version: 1 });

    vi.setSystemTime(11_000);
    await schedule.alarm();
    await schedule.alarm();

    expect(onOutcome).toHaveBeenCalledTimes(2);
    expect(runRows(storage)).toEqual([]);
    expect(events[events.length - 1]).toEqual({
      entityKind: 'scheduled_run',
      type: 'dead_lettered',
      id: 'object:11000',
      scheduledTime: 11_000,
      timestamp: 11_000,
      attempt: 2,
      error: { name: 'Error', message: 'sink down' },
    });
    expect(storage.alarmAt).toBeNull();
  });

  it('cancels future ticks while letting a running run report', async () => {
    start();
    const { run, release } = gatedRuns();
    const { schedule, outcomes } = setup({ run });
    await schedule.set({ expression: '1000', version: 3 });

    vi.setSystemTime(11_000);
    const pass = schedule.alarm();
    await vi.advanceTimersByTimeAsync(0);
    expect(await schedule.cancel()).toBe(true);
    expect(schedule.get()).toBeUndefined();

    await vi.advanceTimersByTimeAsync(5_000);
    release(11_000);
    await pass;
    expect(run).toHaveBeenCalledOnce();
    expect(outcomes).toHaveLength(1);
    expect(await schedule.cancel()).toBe(false);
  });

  it('records a versioned cancel so an older set cannot revive the schedule', async () => {
    start();
    const { schedule } = setup();
    await schedule.set({ expression: '1000', version: 3 });

    expect(await schedule.cancel(2)).toBe(false);
    expect(schedule.get()?.version).toBe(3);
    expect(await schedule.cancel(4)).toBe(true);
    expect(await schedule.set({ expression: '1000', version: 4 })).toBe(false);
    expect(schedule.get()).toBeUndefined();
    expect(await schedule.set({ expression: '2000', version: 5 })).toBe(true);
    expect(schedule.get()).toEqual({
      expression: '2000',
      version: 5,
      jitterMs: 0,
      nextAt: 12_000,
    });
  });

  it('ends ticks when nextOccurrence returns undefined and rejects invalid times', async () => {
    start();

    const { storage, schedule } = setup({
      nextOccurrence: (expression, after) =>
        expression === 'never' ? undefined : after,
    });

    expect(await schedule.set({ expression: 'never', version: 1 })).toBe(true);
    expect(schedule.get()).toEqual({
      expression: 'never',
      version: 1,
      jitterMs: 0,
      nextAt: undefined,
    });
    expect(storage.alarmAt).toBeNull();
    await expect(
      schedule.set({ expression: 'now', version: 2 })
    ).rejects.toThrow(RangeError);
  });

  it('fires each tick jitterMs after its nominal time without drifting', async () => {
    start();

    const run = vi.fn<(run: ScheduledRunContext) => Promise<void>>(
      async () => undefined
    );

    const { storage, schedule, outcomes } = setup({ run });
    await schedule.set({ expression: '1000', version: 1, jitterMs: 700 });
    expect(schedule.get()).toEqual({
      expression: '1000',
      version: 1,
      jitterMs: 700,
      nextAt: 11_000,
    });
    expect(storage.alarmAt).toBe(11_700);

    vi.setSystemTime(11_699);
    await schedule.alarm();
    expect(run).not.toHaveBeenCalled();

    const before = totalChanges(storage);

    for (const time of [11_700, 12_700, 13_700]) {
      vi.setSystemTime(time);
      // eslint-disable-next-line no-await-in-loop
      await schedule.alarm();
    }

    expect(
      run.mock.calls.map(([call]) => [
        call.scheduledTime,
        call.dueAt,
        call.idempotencyKey,
      ])
    ).toEqual([
      [11_000, 11_700, 'object:11000'],
      [12_000, 12_700, 'object:12000'],
      [13_000, 13_700, 'object:13000'],
    ]);
    expect(outcomes[0]?.[0]).toEqual({
      scheduledTime: 11_000,
      dueAt: 11_700,
      idempotencyKey: 'object:11000',
      attempt: 1,
    });
    expect(schedule.get()?.nextAt).toBe(14_000);
    expect(storage.alarmAt).toBe(14_700);
    expect((totalChanges(storage) - before) / 3).toBe(4);
  });

  it('picks a random jitter once per version and keeps it when the version is resent', async () => {
    start();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const { storage, schedule } = setup();
    const jitterMs = { maxMs: 400 };

    expect(
      await schedule.set({ expression: '1000', version: 1, jitterMs })
    ).toBe(true);
    expect(schedule.get()?.jitterMs).toBe(200);

    random.mockReturnValue(0.9);
    storage.alarmAt = null;
    expect(
      await schedule.set({ expression: '1000', version: 1, jitterMs })
    ).toBe(false);
    expect(schedule.get()?.jitterMs).toBe(200);
    expect(storage.alarmAt).toBe(11_500);

    expect(
      await schedule.set({ expression: '1000', version: 2, jitterMs })
    ).toBe(true);
    expect(schedule.get()?.jitterMs).toBe(360);

    await schedule.set({ expression: '1000', version: 3, jitterMs: 50 });
    expect(schedule.get()?.jitterMs).toBe(50);
    await schedule.set({ expression: '1000', version: 4 });
    expect(schedule.get()?.jitterMs).toBe(0);
  });

  it('keeps a random jitter within [0, maxMs]', async () => {
    start();
    const random = vi.spyOn(Math, 'random');
    const { schedule } = setup();
    const jitterMs = { maxMs: 400 };

    random.mockReturnValueOnce(0);
    await schedule.set({ expression: '1000', version: 1, jitterMs });
    expect(schedule.get()?.jitterMs).toBe(0);

    random.mockReturnValueOnce(1 - Number.EPSILON);
    await schedule.set({ expression: '1000', version: 2, jitterMs });
    expect(schedule.get()?.jitterMs).toBe(400);

    random.mockRestore();

    for (let version = 3; version < 100; version += 1) {
      // eslint-disable-next-line no-await-in-loop
      await schedule.set({ expression: '1000', version, jitterMs });
      const picked = schedule.get()?.jitterMs ?? -1;
      expect(Number.isSafeInteger(picked)).toBe(true);
      expect(picked).toBeGreaterThanOrEqual(0);
      expect(picked).toBeLessThanOrEqual(400);
    }
  });

  it.each([
    -1,
    1.5,
    Number.NaN,
    2 ** 31,
    { maxMs: -1 },
    { maxMs: 0.5 },
    { maxMs: 2 ** 31 },
  ])('rejects the jitter %o', async (jitterMs) => {
    const { schedule } = setup();

    await expect(
      schedule.set({ expression: '1000', version: 1, jitterMs })
    ).rejects.toThrow(RangeError);
    expect(schedule.get()).toBeUndefined();
  });

  it.each([null, '5', true])('rejects the jitter type %o', async (jitterMs) => {
    const { schedule } = setup();
    const definition: ScheduleDefinition = { expression: '1000', version: 1 };
    Object.defineProperty(definition, 'jitterMs', {
      value: jitterMs,
      enumerable: true,
    });

    await expect(schedule.set(definition)).rejects.toThrow(TypeError);
    expect(schedule.get()).toBeUndefined();
  });

  it('fires every tick once and in order when jitterMs exceeds the interval', async () => {
    start();

    const run = vi.fn<(run: ScheduledRunContext) => Promise<void>>(
      async () => undefined
    );

    const { schedule } = setup({ run });
    await schedule.set({ expression: '1000', version: 1, jitterMs: 2_500 });

    for (const time of [13_500, 14_000, 14_500, 15_500]) {
      vi.setSystemTime(time);
      // eslint-disable-next-line no-await-in-loop
      await schedule.alarm();
    }

    expect(
      run.mock.calls.map(([call]) => [call.scheduledTime, call.dueAt])
    ).toEqual([
      [11_000, 13_500],
      [12_000, 14_500],
      [13_000, 15_500],
    ]);
    expect(schedule.get()?.nextAt).toBe(14_000);
  });

  it('collapses missed ticks by their jittered time', async () => {
    start();
    const { schedule, outcomes } = setup();
    await schedule.set({ expression: '1000', version: 1, jitterMs: 700 });

    vi.setSystemTime(15_500);
    await schedule.alarm();

    expect(outcomes.map(([run]) => [run.scheduledTime, run.dueAt])).toEqual([
      [11_000, 11_700],
    ]);
    // The 15000 tick fires at 15700, still ahead, so it is not missed.
    expect(schedule.get()?.nextAt).toBe(15_000);
  });

  it('backfills dueAt for runs recorded before the jitter migration', async () => {
    start();
    const storage = new FakeStorage();
    DurabilitySchedule.migrate(
      contextFor(storage),
      'durability_0013_create_schedule'
    );
    storage.sql.exec(
      `INSERT INTO durability_schedule_runs (scheduled_time, state, next_at)
       VALUES (9000, 'complete', 9000)`
    );

    const { schedule, outcomes } = setup({}, storage);
    await schedule.alarm();

    expect(outcomes).toEqual([
      [
        {
          scheduledTime: 9_000,
          dueAt: 9_000,
          idempotencyKey: 'object:9000',
          attempt: 1,
        },
        { status: 'complete' },
      ],
    ]);
    expect(
      DurabilitySchedule.migrate(
        contextFor(storage),
        'durability_0013_create_schedule'
      )
    ).toEqual({
      applied: [],
      rolledBack: [
        'durability_0038_schedule_start_after',
        'durability_0018_schedule_channels',
        'durability_0014_add_schedule_jitter',
      ],
    });
  });

  it('attaches once per scheduler', () => {
    const storage = new FakeStorage();

    const scheduler = new DurabilityScheduler({
      context: contextFor(storage),
    });

    const config = {
      scheduler,
      nextOccurrence: every,
      run: () => undefined,
      onOutcome: () => undefined,
    };

    expect(() => new DurabilitySchedule(config)).not.toThrow();
    expect(() => new DurabilitySchedule(config)).toThrow(
      'already attached to this scheduler'
    );
    const library = { ...config, channel: 'library' };
    expect(() => new DurabilitySchedule(library)).not.toThrow();
    expect(() => new DurabilitySchedule(library)).toThrow(
      'DurabilitySchedule for channel "library" is already attached to this scheduler'
    );
    expect(() => new DurabilitySchedule({ ...config, channel: '' })).toThrow(
      'DurabilitySchedule channel must be a non-empty string'
    );
  });
});

describe('DurabilitySchedule reschedule', () => {
  const changingTicks = (initial: number[]) => {
    let ticks = initial;

    return {
      nextOccurrence: vi.fn((_expression: string, after: number) =>
        ticks.find((tick) => tick > after)
      ),
      change: (next: number[]) => {
        ticks = next;
      },
    };
  };

  const scheduledTimes = (run: { mock: { calls: [ScheduledRunContext][] } }) =>
    run.mock.calls.map(([call]) => call.scheduledTime);

  it('moves the next tick earlier or later and moves the alarm with it', async () => {
    start();

    const run = vi.fn<(run: ScheduledRunContext) => Promise<void>>(
      async () => undefined
    );

    const { nextOccurrence, change } = changingTicks([13_000, 16_000]);
    const { storage, schedule } = setup({ run, nextOccurrence });
    await schedule.set({ expression: 'owned', version: 1 });
    expect(schedule.get()?.nextAt).toBe(13_000);
    expect(storage.alarmAt).toBe(13_000);

    change([12_000, 13_000, 16_000]);
    expect(await schedule.reschedule()).toBe(true);
    expect(schedule.get()?.nextAt).toBe(12_000);
    expect(storage.alarmAt).toBe(12_000);

    change([16_000]);
    expect(await schedule.reschedule()).toBe(true);
    expect(schedule.get()?.nextAt).toBe(16_000);
    expect(storage.alarmAt).toBe(16_000);
    expect(await schedule.reschedule()).toBe(false);

    change([11_000, 13_000]);
    expect(await schedule.reschedule()).toBe(true);
    expect(schedule.get()?.nextAt).toBe(11_000);
    expect(storage.alarmAt).toBe(11_500);

    await vi.advanceTimersByTimeAsync(500);
    expect(scheduledTimes(run)).toEqual([11_000]);
    expect(schedule.get()?.nextAt).toBe(13_000);
  });

  it('leaves a due tick to fire and advances with the new nextOccurrence', async () => {
    start();

    const run = vi.fn<(run: ScheduledRunContext) => Promise<void>>(
      async () => undefined
    );

    const { nextOccurrence, change } = changingTicks([11_000, 14_000]);
    const { schedule } = setup({ run, nextOccurrence });
    await schedule.set({ expression: 'owned', version: 1 });

    vi.setSystemTime(11_000);
    change([12_000, 13_000]);
    expect(await schedule.reschedule()).toBe(false);
    expect(schedule.get()?.nextAt).toBe(11_000);

    await schedule.alarm();
    expect(scheduledTimes(run)).toEqual([11_000]);
    expect(schedule.get()?.nextAt).toBe(12_000);
  });

  it('keeps a tick whose nominal time passed but whose firing time has not, and skips older ones', async () => {
    start();

    const run = vi.fn<(run: ScheduledRunContext) => Promise<void>>(
      async () => undefined
    );

    const { nextOccurrence, change } = changingTicks([15_000]);
    const { storage, schedule } = setup({ run, nextOccurrence });
    await schedule.set({ expression: 'owned', version: 1, jitterMs: 2_000 });
    expect(schedule.get()?.nextAt).toBe(15_000);

    vi.setSystemTime(12_500);
    change([10_000, 11_000, 12_000, 15_000]);
    expect(await schedule.reschedule()).toBe(true);
    expect(nextOccurrence).toHaveBeenLastCalledWith('owned', 10_500);
    expect(schedule.get()?.nextAt).toBe(11_000);
    expect(storage.alarmAt).toBe(13_500);

    for (const time of [13_000, 14_000, 17_000]) {
      vi.setSystemTime(time);
      // eslint-disable-next-line no-await-in-loop
      await schedule.alarm();
    }

    expect(
      run.mock.calls.map(([call]) => [call.scheduledTime, call.dueAt])
    ).toEqual([
      [11_000, 13_000],
      [12_000, 14_000],
      [15_000, 17_000],
    ]);
  });

  it('changes nothing for an unset or cancelled schedule', async () => {
    start();
    const nextOccurrence = vi.fn(every);
    const { storage, schedule } = setup({ nextOccurrence });

    const unset = totalChanges(storage);
    expect(await schedule.reschedule()).toBe(false);
    expect(totalChanges(storage)).toBe(unset);
    expect(schedule.get()).toBeUndefined();
    expect(storage.alarmAt).toBeNull();

    await schedule.set({ expression: '1000', version: 3 });
    await schedule.cancel(4);
    nextOccurrence.mockClear();
    const cancelled = totalChanges(storage);
    expect(await schedule.reschedule()).toBe(false);
    expect(totalChanges(storage)).toBe(cancelled);
    expect(nextOccurrence).not.toHaveBeenCalled();
    expect(schedule.get()).toBeUndefined();
    expect(storage.alarmAt).toBeNull();
    expect(await schedule.set({ expression: '1000', version: 4 })).toBe(false);
    expect(schedule.get()).toBeUndefined();
  });

  it('keeps the version and jitter, so the same version only re-arms and cancels still order by it', async () => {
    start();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const { nextOccurrence, change } = changingTicks([12_000, 13_000]);
    const { storage, schedule } = setup({ nextOccurrence });

    const definition = {
      expression: 'owned',
      version: 7,
      jitterMs: { maxMs: 400 },
    };

    await schedule.set(definition);
    expect(schedule.get()).toEqual({
      expression: 'owned',
      version: 7,
      jitterMs: 200,
      nextAt: 12_000,
    });

    random.mockReturnValue(0.9);
    change([11_000, 13_000]);
    expect(await schedule.reschedule()).toBe(true);

    const rescheduled = {
      expression: 'owned',
      version: 7,
      jitterMs: 200,
      nextAt: 11_000,
    };

    expect(schedule.get()).toEqual(rescheduled);

    change([12_000, 13_000]);
    storage.alarmAt = null;
    expect(await schedule.set(definition)).toBe(false);
    expect(schedule.get()).toEqual(rescheduled);
    expect(storage.alarmAt).toBe(11_500);

    expect(await schedule.cancel(6)).toBe(false);
    expect(schedule.get()).toEqual(rescheduled);
    expect(await schedule.cancel(7)).toBe(true);
    expect(schedule.get()).toBeUndefined();
  });

  it('never fires a tick twice across a reschedule with runs running and queued', async () => {
    start();
    const { run, release } = gatedRuns();

    const { nextOccurrence, change } = changingTicks([
      11_000, 12_000, 13_000, 14_000,
    ]);

    const { storage, schedule, outcomes } = setup({
      run,
      nextOccurrence,
      maxConcurrentRuns: 1,
    });

    await schedule.set({ expression: 'owned', version: 1 });

    vi.setSystemTime(11_000);
    const pass = schedule.alarm();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runRows(storage)).toEqual([
      { scheduled_time: 11_000, state: 'running', attempt: 0 },
      { scheduled_time: 12_000, state: 'queued', attempt: 0 },
    ]);
    expect(schedule.get()?.nextAt).toBe(13_000);

    change([11_000, 11_500, 12_000, 12_500, 14_000]);
    expect(await schedule.reschedule()).toBe(true);
    expect(schedule.get()?.nextAt).toBe(12_500);

    await vi.advanceTimersByTimeAsync(500);
    expect(runRows(storage)).toEqual([
      { scheduled_time: 11_000, state: 'running', attempt: 0 },
      { scheduled_time: 12_000, state: 'queued', attempt: 0 },
      { scheduled_time: 12_500, state: 'queued', attempt: 0 },
    ]);
    expect(schedule.get()?.nextAt).toBe(14_000);

    for (const time of [11_000, 12_000, 12_500]) {
      release(time);
      // eslint-disable-next-line no-await-in-loop
      await vi.advanceTimersByTimeAsync(0);
    }

    await schedule.cancel();
    await vi.advanceTimersByTimeAsync(0);
    await pass;
    expect(scheduledTimes(run)).toEqual([11_000, 12_000, 12_500]);
    expect(outcomes.map(([delivery]) => delivery.scheduledTime)).toEqual([
      11_000, 12_000, 12_500,
    ]);
    expect(runRows(storage)).toEqual([]);
  });

  it('stores no next tick when nextOccurrence returns none, and restores one later', async () => {
    start();

    const run = vi.fn<(run: ScheduledRunContext) => Promise<void>>(
      async () => undefined
    );

    const { nextOccurrence, change } = changingTicks([12_000]);
    const { storage, schedule } = setup({ run, nextOccurrence });
    await schedule.set({ expression: 'owned', version: 1 });

    change([]);
    expect(await schedule.reschedule()).toBe(true);
    expect(schedule.get()).toEqual({
      expression: 'owned',
      version: 1,
      jitterMs: 0,
      nextAt: undefined,
    });
    expect(storage.alarmAt).toBeNull();
    expect(await schedule.reschedule()).toBe(false);

    change([13_000]);
    expect(await schedule.reschedule()).toBe(true);
    expect(schedule.get()?.nextAt).toBe(13_000);
    expect(storage.alarmAt).toBe(13_000);

    vi.setSystemTime(13_000);
    await schedule.alarm();
    expect(scheduledTimes(run)).toEqual([13_000]);
  });

  it('rejects an invalid time and keeps the stored tick', async () => {
    start();
    const { nextOccurrence } = changingTicks([12_000]);
    const { storage, schedule } = setup({ nextOccurrence });
    await schedule.set({ expression: 'owned', version: 1 });

    nextOccurrence.mockImplementationOnce((_expression, after) => after);
    await expect(schedule.reschedule()).rejects.toThrow(RangeError);
    expect(schedule.get()?.nextAt).toBe(12_000);
    expect(storage.alarmAt).toBe(12_000);
  });
});

describe('DurabilitySchedule channels', () => {
  const channelRows = (storage: FakeStorage) =>
    storage.sql
      .exec(
        `SELECT channel, scheduled_time, state FROM durability_schedule_runs
         ORDER BY channel, scheduled_time`
      )
      .toArray();

  it('keeps definitions, versions, cancels and outcomes apart for the same scheduled time', async () => {
    start();
    const storage = new FakeStorage();
    const context = objectContext(storage);
    const app = setup({ context }, storage);
    const library = setup({ channel: 'library', context }, storage);

    expect(await app.schedule.set({ expression: '1000', version: 5 })).toBe(
      true
    );
    expect(await library.schedule.set({ expression: '1000', version: 1 })).toBe(
      true
    );
    expect(await library.schedule.set({ expression: '1000', version: 3 })).toBe(
      true
    );
    expect(app.schedule.get()?.version).toBe(5);
    expect(library.schedule.get()?.version).toBe(3);

    vi.setSystemTime(11_000);
    await app.schedule.alarm();
    expect(app.outcomes).toEqual([
      [
        {
          scheduledTime: 11_000,
          dueAt: 11_000,
          idempotencyKey: 'object:11000',
          attempt: 1,
        },
        { status: 'complete' },
      ],
    ]);
    expect(library.outcomes).toEqual([
      [
        {
          scheduledTime: 11_000,
          dueAt: 11_000,
          idempotencyKey: 'object:11000:"library"',
          attempt: 1,
        },
        { status: 'complete' },
      ],
    ]);
    expect(app.events.map((event) => event.id)).toEqual([
      'object:11000',
      'object:11000',
      'object:11000',
    ]);

    expect(await app.schedule.cancel()).toBe(true);
    expect(await library.schedule.cancel(2)).toBe(false);
    expect(app.schedule.get()).toBeUndefined();
    expect(library.schedule.get()?.nextAt).toBe(12_000);

    vi.setSystemTime(12_000);
    await library.schedule.alarm();
    expect(app.outcomes).toHaveLength(1);
    expect(library.outcomes.map(([run]) => run.scheduledTime)).toEqual([
      11_000, 12_000,
    ]);
    expect(channelRows(storage)).toEqual([]);
  });

  it("does not let a channel holding its runs suppress another channel's tick", async () => {
    start();
    const storage = new FakeStorage();
    const context = objectContext(storage);
    const { run, release } = gatedRuns();

    const slow = setup(
      {
        channel: 'slow',
        run,
        context,
      },
      storage
    );

    const fastRun = vi.fn(async () => undefined);

    const fast = setup(
      {
        channel: 'fast',
        run: fastRun,
        context,
      },
      storage
    );

    await slow.schedule.set({ expression: '1000', version: 1 });
    await fast.schedule.set({ expression: '700', version: 1 });

    vi.setSystemTime(11_000);
    const pass = slow.schedule.alarm();
    const passSettled = isSettled(pass);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledOnce();
    expect(fastRun).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(200);
    expect(fastRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ scheduledTime: 11_200 })
    );
    expect(fast.outcomes).toHaveLength(1);
    expect(passSettled()).toBe(false);

    await slow.schedule.cancel();
    await fast.schedule.cancel();
    release(11_000);
    await vi.advanceTimersByTimeAsync(0);
    await pass;
    expect(slow.outcomes).toHaveLength(1);
  });

  it('retains a removed channel, interrupts only its own runs, and resumes it when it returns', async () => {
    start();

    const reported = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    const storage = new FakeStorage();
    const firstContext = objectContext(storage);
    const stuck = () => new Promise<void>(() => undefined);
    const firstApp = setup({ run: stuck, context: firstContext }, storage);

    const firstLibrary = setup(
      {
        channel: 'library',
        run: stuck,
        context: firstContext,
      },
      storage
    );

    await firstApp.schedule.set({ expression: '1000', version: 1 });
    await firstLibrary.schedule.set({ expression: '1000', version: 1 });
    vi.setSystemTime(11_000);
    void firstApp.schedule.alarm();
    await vi.advanceTimersByTimeAsync(0);
    expect(channelRows(storage)).toEqual([
      {
        channel: 'default',
        scheduled_time: 11_000,
        state: 'running',
      },
      {
        channel: 'library',
        scheduled_time: 11_000,
        state: 'running',
      },
    ]);

    // A deploy removed the library: only the application's channel attaches.
    const secondApp = setup({}, storage);
    vi.setSystemTime(12_000);
    await secondApp.schedule.alarm();
    expect(
      secondApp.outcomes.map(([run, outcome]) => [
        run.idempotencyKey,
        outcome.status,
      ])
    ).toEqual([
      ['object:11000', 'errored'],
      ['object:12000', 'complete'],
    ]);
    expect(
      secondApp.events
        .filter((event) => event.type === 'settled')
        .map((event) => event.id)
    ).toEqual(['object:11000', 'object:12000']);
    expect(channelRows(storage)).toEqual([
      {
        channel: 'library',
        scheduled_time: 11_000,
        state: 'running',
      },
    ]);
    expect(
      storage.sql
        .exec(
          "SELECT next_at FROM durability_schedule WHERE channel = 'library'"
        )
        .toArray()
    ).toEqual([{ next_at: 12_000 }]);
    expect(reported).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'durability.channel_missing' })
    );
    // The removed channel's retained rows stay dormant instead of arming the alarm.
    await secondApp.schedule.cancel();
    expect(storage.alarmAt).toBeNull();

    const thirdContext = objectContext(storage);
    setup({ context: thirdContext }, storage);

    const library = setup(
      { channel: 'library', context: thirdContext },
      storage
    );

    vi.setSystemTime(13_500);
    await library.schedule.alarm();
    expect(library.outcomes).toEqual([
      [
        {
          scheduledTime: 11_000,
          dueAt: 11_000,
          idempotencyKey: 'object:11000:"library"',
          attempt: 1,
        },
        {
          status: 'errored',
          error: {
            name: 'ScheduledRunInterruptedError',
            message:
              'Scheduled run was interrupted before it reported an outcome',
          },
        },
      ],
      [
        expect.objectContaining({ scheduledTime: 12_000 }),
        { status: 'complete' },
      ],
    ]);
    expect(library.schedule.get()?.nextAt).toBe(14_000);
    expect(channelRows(storage)).toEqual([]);
  });

  it('logs a removed configuration and resumes it when its channel returns without a write', async () => {
    start();
    const storage = new FakeStorage();
    const original = setup({ channel: 'library' }, storage);
    await original.schedule.set({ expression: '1000', version: 1 });
    vi.clearAllTimers();

    const reported = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    const application = setup({}, storage);
    vi.setSystemTime(11_000);
    await application.schedule.alarm();
    expect(channelRows(storage)).toEqual([]);
    expect(storage.alarmAt).toBeNull();
    expect(reported).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'durability.channel_missing',
        channel: 'library',
      })
    );

    vi.setSystemTime(12_000);
    const run = vi.fn(async () => undefined);
    const restored = setup({ channel: 'library', run }, storage);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        scheduledTime: 11_000,
      })
    );
    expect(restored.outcomes).toHaveLength(1);
    await restored.schedule.cancel();
    expect(storage.alarmAt).toBeNull();
  });

  it('keeps legacy default keys and gives named channels keys no other channel can produce', async () => {
    start();
    const storage = new FakeStorage();
    const context = contextFor(storage);
    const keys = new Map<string, string>();

    for (const channel of ['default', '1', '11000', 'a:1', 'x"y']) {
      const { schedule } = setup(
        {
          channel,
          context,
          run: ({ idempotencyKey }) => {
            keys.set(channel, idempotencyKey);
          },
        },
        storage
      );

      // eslint-disable-next-line no-await-in-loop
      await schedule.set({ expression: '1000', version: 1 });
    }

    vi.setSystemTime(11_000);
    await new DurabilityScheduler({ context }).alarm();
    expect(Object.fromEntries(keys)).toEqual({
      default: '11000',
      '1': '11000:"1"',
      '11000': '11000:"11000"',
      'a:1': '11000:"a:1"',
      'x"y': '11000:"x\\"y"',
    });
  });

  it('moves a legacy schedule and its runs to the default channel', async () => {
    start();
    const storage = new FakeStorage();
    DurabilitySchedule.migrate(
      contextFor(storage),
      'durability_0014_add_schedule_jitter'
    );
    storage.sql.exec(
      `INSERT INTO durability_schedule (id, version, expression, next_at, jitter_ms)
       VALUES (1, 3, '1000', 11000, 0)`
    );
    storage.sql.exec(
      `INSERT INTO durability_schedule_runs
         (scheduled_time, state, next_at, due_at)
       VALUES (9000, 'complete', 9000, 9000), (10000, 'running', 10000, 10000)`
    );

    const { schedule, outcomes } = setup({}, storage);
    expect(channelRows(storage)).toEqual([
      {
        channel: 'default',
        scheduled_time: 9_000,
        state: 'complete',
      },
      {
        channel: 'default',
        scheduled_time: 10_000,
        state: 'running',
      },
    ]);
    expect(schedule.get()).toEqual({
      expression: '1000',
      version: 3,
      jitterMs: 0,
      nextAt: 11_000,
    });
    expect(await schedule.set({ expression: '1000', version: 3 })).toBe(false);

    vi.setSystemTime(11_000);
    await schedule.alarm();
    expect(
      outcomes.map(([run, outcome]) => [run.idempotencyKey, outcome.status])
    ).toEqual([
      ['object:9000', 'complete'],
      ['object:10000', 'errored'],
      ['object:11000', 'complete'],
    ]);
    expect(channelRows(storage)).toEqual([]);
  });

  it('downgrades default-channel data and refuses to discard named channels', async () => {
    start();
    const storage = new FakeStorage();
    const context = objectContext(storage);
    const app = setup({ context }, storage);
    const library = setup({ channel: 'library', context }, storage);
    await app.schedule.set({ expression: '1000', version: 2 });
    await library.schedule.set({ expression: '1000', version: 1 });
    await library.schedule.cancel();

    expect(() =>
      DurabilitySchedule.migrate(
        contextFor(storage),
        'durability_0014_add_schedule_jitter'
      )
    ).toThrow(/cannot_downgrade_nondefault_channels/);
    expect(library.schedule.get()).toBeUndefined();
    expect(app.schedule.get()?.version).toBe(2);

    storage.sql.exec(
      "DELETE FROM durability_schedule WHERE channel = 'library'"
    );
    expect(
      DurabilitySchedule.migrate(
        contextFor(storage),
        'durability_0014_add_schedule_jitter'
      )
    ).toEqual({
      applied: [],
      rolledBack: [
        'durability_0038_schedule_start_after',
        'durability_0018_schedule_channels',
      ],
    });
    expect(
      storage.sql.exec('SELECT * FROM durability_schedule').toArray()
    ).toEqual([
      {
        id: 1,
        version: 2,
        expression: '1000',
        next_at: 11_000,
        jitter_ms: 0,
      },
    ]);
  });

  it('does not write a redundant alarm or trailing transaction when constructed inside alarm()', async () => {
    start();
    const storage = new FakeStorage();
    const initial = setup({}, storage);
    await initial.schedule.set({ expression: '60000', version: 1 });

    vi.setSystemTime(60_000);
    storage.alarmAt = null;

    const pending: Promise<unknown>[] = [];

    const context = {
      ...objectContext(storage),
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
    };

    const setAlarm = vi.spyOn(storage, 'setAlarm');
    const transaction = vi.spyOn(storage, 'transaction');

    const woken = setup({ context }, storage);
    await woken.schedule.alarm();
    await Promise.allSettled(pending);

    expect(setAlarm).toHaveBeenCalledTimes(1);
    expect(setAlarm).toHaveBeenCalledWith(120_000);
    expect(transaction).toHaveBeenCalledTimes(4);
    expect(woken.outcomes).toHaveLength(1);
    expect(storage.alarmAt).toBe(120_000);
  });

  it('skips opening a transaction on wake when the physical alarm is already aligned', async () => {
    start();
    const storage = new FakeStorage();
    const initial = setup({}, storage);
    await initial.schedule.set({ expression: '60000', version: 1 });
    expect(storage.alarmAt).toBe(60_000);

    const pending: Promise<unknown>[] = [];

    const context = {
      ...objectContext(storage),
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
    };

    const setAlarm = vi.spyOn(storage, 'setAlarm');
    const transaction = vi.spyOn(storage, 'transaction');

    setup({ context }, storage);
    await Promise.allSettled(pending);

    expect(setAlarm).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(storage.alarmAt).toBe(60_000);
  });

  it('keeps the schedule as the run, outcome and retry callback receiver', async () => {
    start();
    const run = vi.fn(async () => undefined);

    const onOutcome = vi
      .fn<NonNullable<DurabilityScheduleConfig['onOutcome']>>()
      .mockRejectedValueOnce(new Error('retry'));

    const delay = vi.fn(() => 0);
    const { schedule } = setup({ run, onOutcome, outcomeRetries: { delay } });

    await schedule.set({ expression: '1000', version: 1 });
    vi.setSystemTime(11_000);
    await schedule.alarm();

    expect(run.mock.contexts[0]).toBe(schedule);
    expect(onOutcome.mock.contexts[0]).toBe(schedule);
    expect(delay.mock.contexts[0]).toBe(schedule);
  });
});

describe('DurabilitySchedule without onOutcome', () => {
  const untracked = (
    overrides: Overrides = {},
    storage = new FakeStorage(),
    alarmHandoffMs?: number
  ) => setup({ reportsOutcomes: false, ...overrides }, storage, alarmHandoffMs);

  const startHangingRun = async (storage: FakeStorage) => {
    start();
    const { run, release } = gatedRuns();
    const { schedule } = untracked({ run }, storage);
    await schedule.set({ expression: '1000', version: 1 });
    vi.setSystemTime(11_000);
    const pass = schedule.alarm();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledOnce();

    return { schedule, pass, release };
  };

  it('writes one row and one alarm per run in two transactions', async () => {
    start();

    const { storage, schedule, events } = untracked({
      run: () => new Promise((resolve) => setTimeout(resolve, 100)),
    });

    await schedule.set({ expression: '5000', version: 1 });
    const before = totalChanges(storage);
    const setAlarm = vi.spyOn(storage, 'setAlarm');
    const transaction = vi.spyOn(storage, 'transaction');

    for (const time of [15_000, 20_000, 25_000]) {
      vi.setSystemTime(time);
      storage.alarmAt = null;
      const pass = schedule.alarm();
      // eslint-disable-next-line no-await-in-loop
      await vi.advanceTimersByTimeAsync(0);
      expect(runRows(storage)).toEqual([]);
      // eslint-disable-next-line no-await-in-loop
      await vi.advanceTimersByTimeAsync(100);
      // eslint-disable-next-line no-await-in-loop
      await pass;
      expect(storage.alarmAt).toBe(time + 5_000);
    }

    expect((totalChanges(storage) - before) / 3).toBe(1);
    expect(setAlarm).toHaveBeenCalledTimes(3);
    expect(transaction).toHaveBeenCalledTimes(6);
    expect(events.filter((event) => event.type === 'settled')).toEqual(
      [15_000, 20_000, 25_000].map((scheduledTime) =>
        expect.objectContaining({
          scheduledTime,
          outcome: 'complete',
          durationMs: 100,
        })
      )
    );
  });

  it('does not start an interrupted run again, and fires the next tick on time', async () => {
    const storage = new FakeStorage();
    await startHangingRun(storage);
    expect(storage.alarmAt).toBe(12_000);

    const run = vi.fn(async () => undefined);
    const restarted = untracked({ run }, storage);
    await restarted.schedule.alarm();
    expect(run).not.toHaveBeenCalled();

    vi.setSystemTime(12_000);
    await restarted.schedule.alarm();
    expect(run).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ scheduledTime: 12_000 })
    );
  });

  it('holds the alarm open and fires later ticks while a run is in flight', async () => {
    const storage = new FakeStorage();
    const { schedule, pass, release } = await startHangingRun(storage);
    const passSettled = isSettled(pass);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(passSettled()).toBe(false);
    expect(schedule.get()?.nextAt).toBe(13_000);

    await schedule.cancel();
    release(11_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(passSettled()).toBe(false);
    release(12_000);
    await vi.advanceTimersByTimeAsync(0);
    await pass;
    expect(storage.alarmAt).toBeNull();
  });

  it('keeps an alarm for a run in flight after the handoff when no tick is left', async () => {
    start();
    const storage = new FakeStorage();
    const { run, release } = gatedRuns();
    const { schedule } = untracked({ run }, storage, 100);
    await schedule.set({ expression: '1000', version: 1 });
    vi.setSystemTime(11_000);
    storage.alarmAt = null;
    const first = schedule.alarm();
    await vi.advanceTimersByTimeAsync(100);
    await first;

    await schedule.cancel();
    expect(storage.alarmAt).not.toBeNull();

    storage.alarmAt = null;
    const second = schedule.alarm();
    release(11_000);
    await vi.advanceTimersByTimeAsync(0);
    await second;
    expect(storage.alarmAt).toBeNull();
  });

  it('stores only runs waiting for a slot and starts them in order after an eviction', async () => {
    start();
    const storage = new FakeStorage();
    const { run } = gatedRuns();
    const first = untracked({ run, maxConcurrentRuns: 1 }, storage);
    await first.schedule.set({ expression: '1000', version: 1 });
    vi.setSystemTime(11_000);
    void first.schedule.alarm();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run).toHaveBeenCalledOnce();
    expect(runRows(storage)).toEqual([
      { scheduled_time: 12_000, state: 'queued', attempt: 0 },
      { scheduled_time: 13_000, state: 'queued', attempt: 0 },
    ]);

    const starts: number[] = [];

    const restarted = untracked(
      {
        maxConcurrentRuns: 1,
        run: ({ scheduledTime }) => {
          starts.push(scheduledTime);
        },
      },
      storage
    );

    await restarted.schedule.alarm();
    expect(starts).toEqual([12_000, 13_000]);
    expect(runRows(storage)).toEqual([]);
  });

  it('keeps a timed-out run in its slot until the handler settles', async () => {
    start();
    const { run, release } = gatedRuns();

    const { storage, schedule, events } = untracked({
      run,
      maxConcurrentRuns: 1,
      runTimeoutMs: 100,
    });

    await schedule.set({ expression: '1000', version: 1 });
    vi.setSystemTime(11_000);
    void schedule.alarm();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'settled',
        scheduledTime: 11_000,
        outcome: 'errored',
        error: expect.objectContaining({ name: 'ScheduledRunTimeoutError' }),
      })
    );
    expect(run).toHaveBeenCalledOnce();
    expect(runRows(storage)).toEqual([
      { scheduled_time: 12_000, state: 'queued', attempt: 0 },
    ]);

    release(11_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);
    expect(runRows(storage)).toEqual([]);
  });

  it('discards runs recorded while onOutcome was set, without starting them again', async () => {
    start();
    const storage = new FakeStorage();

    const first = setup(
      {
        maxConcurrentRuns: 2,
        run: ({ scheduledTime }) =>
          scheduledTime === 11_000
            ? new Promise(() => undefined)
            : Promise.resolve(),
        onOutcome: () => {
          throw new Error('unavailable');
        },
        outcomeRetries: { delay: () => 60_000 },
      },
      storage
    );

    await first.schedule.set({ expression: '1000', version: 1 });
    vi.setSystemTime(11_000);
    void first.schedule.alarm();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runRows(storage)).toEqual([
      { scheduled_time: 11_000, state: 'running', attempt: 0 },
      { scheduled_time: 12_000, state: 'complete', attempt: 1 },
    ]);

    const run = vi.fn(async () => undefined);
    const { schedule, events } = untracked({ run }, storage);
    await schedule.alarm();
    expect(run).not.toHaveBeenCalled();
    expect(runRows(storage)).toEqual([]);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'settled',
        scheduledTime: 11_000,
        outcome: 'errored',
        error: expect.objectContaining({
          name: 'ScheduledRunInterruptedError',
        }),
      }),
    ]);
    expect(storage.alarmAt).toBe(13_000);
  });

  it('rejects an onOutcome that is not a function', () => {
    expect(() =>
      setup({
        // @ts-expect-error -- exercises the runtime check
        onOutcome: 'report',
      })
    ).toThrow(new TypeError('Schedule onOutcome must be a function'));
  });
});
