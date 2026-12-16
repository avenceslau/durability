import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Durability,
  DurabilityAlarms,
  DurabilityDestroyedError,
  DurabilityScheduler,
  type DurableCall,
} from '../index';
import { DurabilityOutbox } from '../experimental';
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

const setup = (work: (call: DurableCall<null>) => Promise<void>) => {
  const storage = new FakeStorage();

  const scheduler = new DurabilityScheduler({
    context: contextFor(storage),
    alarmConcurrency: 1,
  });

  const durability = new Durability({ scheduler, handlers: { work } });

  const alarms = new DurabilityAlarms({
    scheduler,
    handlers: { cleanup: async () => undefined },
  });

  return { storage, scheduler, durability, alarms };
};

describe('DurabilityScheduler.destroy', () => {
  it('waits for a running attempt, then deletes the storage and the alarm', async () => {
    let finish: (() => void) | undefined;
    const started: string[] = [];

    const { storage, scheduler, durability, alarms } = setup(({ id }) => {
      started.push(id);

      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    });

    await durability.work({ id: 'first', payload: null });
    await durability.work({ id: 'second', payload: null });
    await alarms.cleanup(Date.now() + 60_000);
    expect(started).toEqual(['first']);
    expect(storage.alarmAt).not.toBeNull();

    let destroyed = false;

    const destroying = scheduler.destroy().then(() => {
      destroyed = true;
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(destroyed).toBe(false);
    expect(tables(storage)).toContain('durability_calls');

    finish?.();
    await destroying;

    // The attempt waiting for the permit never started.
    expect(started).toEqual(['first']);
    expect(tables(storage)).toEqual([]);
    expect(storage.alarmAt).toBeNull();
  });

  it('refuses further use of the instance', async () => {
    const { storage, scheduler, durability, alarms } = setup(
      async () => undefined
    );

    await scheduler.destroy();

    await expect(
      durability.work({ id: 'late', payload: null })
    ).rejects.toBeInstanceOf(DurabilityDestroyedError);
    await expect(alarms.cleanup(Date.now())).rejects.toBeInstanceOf(
      DurabilityDestroyedError
    );
    await expect(scheduler.alarm()).resolves.toBeUndefined();
    expect(tables(storage)).toEqual([]);
    expect(storage.alarmAt).toBeNull();
  });

  it('aborts an attempt still running after the wait and deletes anyway', async () => {
    let aborted: unknown;

    const { storage, scheduler, durability } = setup(
      ({ signal }) =>
        new Promise<void>(() => {
          signal.addEventListener('abort', () => {
            aborted = signal.reason;
          });
        })
    );

    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await durability.work({ id: 'stuck', payload: null });

    const destroying = scheduler.destroy({ waitMs: 5_000 });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(tables(storage)).toContain('durability_calls');

    await vi.advanceTimersByTimeAsync(1);
    await destroying;

    expect(aborted).toBeInstanceOf(DurabilityDestroyedError);
    expect(tables(storage)).toEqual([]);
  });

  it('returns the same promise when called again', async () => {
    const { scheduler } = setup(async () => undefined);

    const first = scheduler.destroy();

    await expect(scheduler.destroy()).resolves.toBeUndefined();
    await first;
  });
});

describe('DurabilityScheduler.destroy with outboxes', () => {
  const consoleErrors = () =>
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

  const reported = (errors: ReturnType<typeof consoleErrors>): unknown[] =>
    errors.mock.calls.map(([report]) => report?.event);

  it('waits for an outbox publication in flight and writes nothing after it', async () => {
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
    expect(published).toEqual([['invoice-1']]);

    let destroyed = false;

    const destroying = scheduler.destroy().finally(() => {
      destroyed = true;
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(destroyed).toBe(false);
    expect(tables(storage)).toContain('durability_outbox');

    finish?.();
    await destroying;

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
