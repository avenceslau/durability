import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Durability,
  DurabilityAlarms,
  DurabilityDestroyedError,
  DurabilityLog,
  DurabilityScheduler,
  type DurableCall,
} from '../index';
import { DurabilityOutbox } from '../experimental';
import { engineFor } from './index';
import { contextFor, FakeStorage } from '../test-fakes';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const tables = (storage: FakeStorage): string[] =>
  storage.sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table'"
    )
    .toArray()
    .map((row) => row.name);

const setup = (
  work: (call: DurableCall<null>) => Promise<void>,
  cleanup = async () => undefined
) => {
  const storage = new FakeStorage();

  const scheduler = new DurabilityScheduler({
    context: contextFor(storage),
    alarmConcurrency: 1,
  });

  const durability = new Durability({ scheduler, handlers: { work } });

  const alarms = new DurabilityAlarms({
    scheduler,
    handlers: { cleanup },
  });

  return {
    storage,
    scheduler,
    durability,
    alarms,
  };
};

const pendingWork = () => {
  let finish!: () => void;

  const promise = new Promise<void>((resolve) => {
    finish = resolve;
  });

  return { promise, finish };
};

const expectDestroyToWait = async (
  scheduler: DurabilityScheduler,
  storage: FakeStorage,
  table: string,
  finish: () => void
) => {
  const destroyed = vi.fn();
  const destroying = scheduler.destroy().finally(destroyed);

  await vi.advanceTimersByTimeAsync(1_000);
  expect(destroyed).not.toHaveBeenCalled();
  expect(tables(storage)).toContain(table);

  finish();
  await destroying;
};

describe('DurabilityScheduler.destroy', () => {
  it('waits for a running attempt, then deletes the storage and the alarm', async () => {
    const work = pendingWork();
    const started: string[] = [];

    const fixture = setup(({ id }) => {
      started.push(id);

      return work.promise;
    });

    await fixture.durability.work({ id: 'first', payload: null });
    await fixture.durability.work({ id: 'second', payload: null });
    await fixture.alarms.cleanup(Date.now() + 60_000);
    expect(started).toEqual(['first']);
    expect(fixture.storage.alarmAt).not.toBeNull();

    await expectDestroyToWait(
      fixture.scheduler,
      fixture.storage,
      'durability_calls',
      work.finish
    );
    expect(started).toEqual(['first']);
    expect(tables(fixture.storage)).toEqual([]);
    expect(fixture.storage.alarmAt).toBeNull();
  });

  it('skips a named alarm waiting for a permit when destruction begins', async () => {
    const { promise, finish } = pendingWork();
    const cleanup = vi.fn(async () => undefined);
    const { scheduler, durability, alarms } = setup(() => promise, cleanup);

    await durability.work({ id: 'first', payload: null });
    await alarms.cleanup(Date.now());
    const alarm = scheduler.alarm();
    await vi.advanceTimersByTimeAsync(0);
    expect(cleanup).not.toHaveBeenCalled();

    const destroying = scheduler.destroy();
    finish();
    await Promise.all([alarm, destroying]);
    expect(cleanup).not.toHaveBeenCalled();
  });

  it('startExecution resolves without registering work during destruction', async () => {
    const { scheduler, durability } = setup(async () => undefined);
    const engine = engineFor({ scheduler });
    const start = vi.spyOn(engine, 'startExecution');
    await durability.work({ id: 'first', payload: null });

    const [spec] = start.mock.calls[0]!;
    const active = new Map();
    const destroying = scheduler.destroy();
    const execution = engine.startExecution({ ...spec, active });

    expect(active.size).toBe(0);
    await expect(execution).resolves.toBeUndefined();
    await destroying;
  });

  const startAlarm = (runDue: () => Promise<void>) => {
    const storage = new FakeStorage();

    const scheduler = new DurabilityScheduler({
      context: contextFor(storage),
      alarmHandoffMs: 100,
    });

    engineFor({ scheduler }).register({
      table: { name: 'work', key: 'id' },
      nextPendingAt: () => undefined,
      runDue,
    });

    return {
      storage,
      scheduler,
      alarm: scheduler.alarm(),
    };
  };

  it('does not set a fallback alarm when work fails after destruction', async () => {
    const work = pendingWork();

    const { storage, scheduler, alarm } = startAlarm(async () => {
      await work.promise;
      throw new Error('late failure');
    });

    await scheduler.destroy();
    work.finish();
    await alarm;
    expect(storage.alarmAt).toBeNull();
  });

  it('skips handoff after destruction while work is still pending', async () => {
    const work = pendingWork();
    const { storage, scheduler, alarm } = startAlarm(() => work.promise);
    await scheduler.destroy();

    await vi.advanceTimersByTimeAsync(100);
    await alarm;
    expect(storage.alarmAt).toBeNull();
    work.finish();
  });

  it('drains a handoff transaction before deleting storage', async () => {
    const work = pendingWork();
    const { storage, scheduler, alarm } = startAlarm(() => work.promise);
    const commit = pendingWork();
    storage.transactionCommitBarrier = commit.promise;

    await vi.advanceTimersByTimeAsync(100);
    expect(storage.alarmAt).not.toBeNull();

    const destroying = scheduler.destroy({ waitMs: 1 });
    await vi.advanceTimersByTimeAsync(2);
    expect(storage.alarmAt).not.toBeNull();

    commit.finish();
    work.finish();
    await Promise.all([alarm, destroying]);
    expect(storage.alarmAt).toBeNull();
  });

  it('skips invocation when destruction begins during attempt_started', async () => {
    const scheduler = new DurabilityScheduler({
      context: contextFor(new FakeStorage()),
    });

    const work = vi.fn(async () => undefined);
    let destroying: Promise<void> | undefined;

    const durability = new Durability({
      scheduler,
      handlers: { work },
      onLifecycleEvent(event) {
        if (event.type === 'attempt_started') {
          destroying = scheduler.destroy();
        }
      },
    });

    await durability.work({ id: 'first', payload: null });
    expect(destroying).toBeDefined();
    await destroying;
    expect(work).not.toHaveBeenCalled();
  });

  it('rejects direct log writes after destruction', async () => {
    const { scheduler } = setup(async () => undefined);
    const log = new DurabilityLog({ scheduler });
    await scheduler.destroy();

    await expect(log.commit('consumer', 1)).rejects.toBeInstanceOf(
      DurabilityDestroyedError
    );
  });

  it('refuses further use of the instance', async () => {
    const fixture = setup(async () => undefined);

    await fixture.scheduler.destroy();

    await expect(
      fixture.durability.work({ id: 'late', payload: null })
    ).rejects.toBeInstanceOf(DurabilityDestroyedError);
    await expect(fixture.alarms.cleanup(Date.now())).rejects.toBeInstanceOf(
      DurabilityDestroyedError
    );
    await expect(fixture.scheduler.alarm()).resolves.toBeUndefined();
    expect(tables(fixture.storage)).toEqual([]);
    expect(fixture.storage.alarmAt).toBeNull();
  });

  it('aborts an attempt still running after the wait and deletes anyway', async () => {
    let signal: AbortSignal | undefined;

    const { storage, scheduler, durability } = setup((call) => {
      signal = call.signal;

      return new Promise<void>(() => undefined);
    });

    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await durability.work({ id: 'stuck', payload: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(signal?.aborted).toBe(false);

    const destroying = scheduler.destroy({ waitMs: 5_000 });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(tables(storage)).toContain('durability_calls');

    await vi.advanceTimersByTimeAsync(1);
    await destroying;

    expect(signal?.reason).toBeInstanceOf(DurabilityDestroyedError);
    expect(tables(storage)).toEqual([]);
  });

  it('skips publication when destruction begins during the claim commit', async () => {
    const storage = new FakeStorage();
    const scheduler = new DurabilityScheduler({ context: contextFor(storage) });
    const publish = vi.fn(async () => undefined);
    const outbox = new DurabilityOutbox<string>({ scheduler, publish });

    await outbox.stage('invoice', 'sent');
    const commit = pendingWork();
    storage.transactionCommitBarrier = commit.promise;
    await vi.advanceTimersByTimeAsync(0);

    const claim = storage.sql
      .exec('SELECT attempt FROM durability_outbox')
      .one();

    expect(claim).toMatchObject({ attempt: 1 });
    const destroying = scheduler.destroy();
    commit.finish();
    await destroying;
    expect(publish).not.toHaveBeenCalled();
  });

  it.each(['replace', 'queue'] as const)(
    'skips %s delivery when the attempt hook destroys the scheduler',
    async (mode) => {
      const { scheduler } = setup(async () => undefined);
      const send = vi.fn(async () => undefined);
      let destroying: Promise<void> | undefined;

      const outbox = new DurabilityOutbox<string>({
        scheduler,
        ...(mode === 'queue'
          ? { mode, deliver: send }
          : { mode, publish: send }),
        onLifecycleEvent(event) {
          if (event.type === 'attempt_started') {
            destroying = scheduler.destroy();
          }
        },
      });

      await outbox.stage('invoice', 'sent');
      await vi.advanceTimersByTimeAsync(0);
      expect(destroying).toBeDefined();
      await destroying;
      expect(send).not.toHaveBeenCalled();
    }
  );

  it('returns the same promise when called again', async () => {
    const { scheduler } = setup(async () => undefined);

    const first = scheduler.destroy();

    expect(scheduler.destroy()).toBe(first);
    await first;
  });
});

describe('DurabilityScheduler.destroy with outboxes', () => {
  it.each(['replace', 'queue'] as const)(
    'refuses new %s entries while destruction waits for an active handler',
    async (mode) => {
      const work = pendingWork();
      const { durability, scheduler, storage } = setup(() => work.promise);
      const send = vi.fn(async () => undefined);

      const outbox = new DurabilityOutbox<string>({
        scheduler,
        ...(mode === 'queue'
          ? { mode, deliver: send }
          : { mode, publish: send }),
      });

      await durability.work({ id: 'running', payload: null });
      const destroying = scheduler.destroy();

      expect(() => outbox.stageSync('sync', 'late')).toThrow(
        DurabilityDestroyedError
      );
      await expect(outbox.stage('async', 'late')).rejects.toBeInstanceOf(
        DurabilityDestroyedError
      );
      expect(tables(storage)).toContain('durability_outbox');
      work.finish();
      await destroying;
      expect(send).not.toHaveBeenCalled();
      expect(tables(storage)).toEqual([]);
    }
  );

  const consoleErrors = () =>
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

  const reported = (errors: ReturnType<typeof consoleErrors>): unknown[] =>
    errors.mock.calls.map(([report]) => report?.event);

  it('waits for an outbox publication in flight and writes nothing after it', async () => {
    const storage = new FakeStorage();
    const scheduler = new DurabilityScheduler({ context: contextFor(storage) });
    const errors = consoleErrors();

    const work = pendingWork();
    const published: string[][] = [];

    const outbox = new DurabilityOutbox<string>({
      scheduler,
      publish: (entries) => {
        published.push(entries.map((entry) => entry.key));

        return work.promise;
      },
    });

    await outbox.stage('invoice-1', 'sent');
    await vi.advanceTimersByTimeAsync(0);
    expect(published).toEqual([['invoice-1']]);

    await expectDestroyToWait(
      scheduler,
      storage,
      'durability_outbox',
      work.finish
    );

    expect(published).toEqual([['invoice-1']]);
    expect(tables(storage)).toEqual([]);
    expect(reported(errors)).toEqual([]);
  });

  it('abandons an outbox publication still running after the wait and publishes or writes nothing after it', async () => {
    const storage = new FakeStorage();
    const scheduler = new DurabilityScheduler({ context: contextFor(storage) });
    const errors = consoleErrors();

    let finish: (() => void) | undefined;
    const published: string[][] = [];

    const outbox = new DurabilityOutbox<string>({
      scheduler,
      publish: (entries) => {
        published.push(entries.map((entry) => entry.key));

        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      },
    });

    await outbox.stage('invoice-1', 'sent');
    await vi.advanceTimersByTimeAsync(0);
    await outbox.stage('invoice-2', 'sent');
    expect(published).toEqual([['invoice-1']]);

    const destroying = scheduler.destroy({ waitMs: 5_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    await destroying;
    expect(tables(storage)).toEqual([]);

    finish?.();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(published).toEqual([['invoice-1']]);
    expect(tables(storage)).toEqual([]);
    expect(reported(errors)).toEqual(['durability.destroy.work_abandoned']);
  });

  it('aborts a queue-mode delivery still running after the wait and starts no other', async () => {
    const storage = new FakeStorage();
    const scheduler = new DurabilityScheduler({ context: contextFor(storage) });
    const errors = consoleErrors();

    const delivered: string[] = [];
    let reason: unknown;
    let finish: (() => void) | undefined;

    const shipments = new DurabilityOutbox<string>({
      scheduler,
      mode: 'queue',
      onDelivered: () => {
        throw new Error('a delivery settled after destroy');
      },
      deliver: ({ value, signal }) => {
        delivered.push(value);
        signal.addEventListener('abort', () => {
          reason = signal.reason;
        });

        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      },
    });

    await shipments.stage('shipment-1', 'first');
    await shipments.stage('shipment-2', 'second');
    await vi.advanceTimersByTimeAsync(0);
    expect(delivered).toEqual(['first']);

    const destroying = scheduler.destroy({ waitMs: 5_000 });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(reason).toBeUndefined();
    expect(tables(storage)).toContain('durability_outbox_queue');

    await vi.advanceTimersByTimeAsync(1);
    await destroying;

    expect(reason).toBeInstanceOf(DurabilityDestroyedError);
    expect(tables(storage)).toEqual([]);

    finish?.();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(delivered).toEqual(['first']);
    expect(tables(storage)).toEqual([]);
    expect(reported(errors)).toEqual(['durability.destroy.work_abandoned']);
  });
});
