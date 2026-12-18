import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DurabilityAlarms,
  DurabilityDestroyedError,
  DurabilityScheduler,
  type SchedulerSource,
} from '../index';
import { DurabilityOutbox } from '../experimental';
import { contextFor, FakeStorage } from '../test-fakes';
import { engineFor } from './index';

const start = 1_800_000_000_000;
const minute = 60_000;

const reminders: SchedulerSource = {
  id: 'reminders',
  migrations: [
    {
      name: '001_create',
      up: 'CREATE TABLE reminders (due INTEGER NOT NULL)',
      down: 'DROP TABLE reminders',
    },
  ],
  nextAt(sql) {
    return (
      sql
        .exec<{ due: number | null }>('SELECT MIN(due) AS due FROM reminders')
        .one().due ?? undefined
    );
  },
  runDue({ sql, now }) {
    sql.exec('DELETE FROM reminders WHERE due <= ?', now);
  },
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('DurabilityScheduler.register', () => {
  it('reconciles one physical alarm across a custom source and a named alarm', async () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    const scheduler = new DurabilityScheduler({ context });
    const cleanup = vi.fn(async () => undefined);
    const alarms = new DurabilityAlarms({ context, handlers: { cleanup } });
    const source = scheduler.register(reminders);

    await alarms.cleanup(start + 2 * minute);

    const due = source.commit((sql) => {
      sql.exec('INSERT INTO reminders VALUES (?)', start + minute);

      return reminders.nextAt(sql);
    });

    expect(due).toBe(start + minute);
    expect(storage.alarmAt).toBe(due);
    await scheduler.alarm();
    expect(reminders.nextAt(storage.sql)).toBe(due);

    vi.setSystemTime(start + minute);
    await alarms.alarm();
    expect(reminders.nextAt(storage.sql)).toBeUndefined();
    expect(cleanup).not.toHaveBeenCalled();
    expect(storage.alarmAt).toBe(start + 2 * minute);

    vi.setSystemTime(start + 2 * minute);
    await scheduler.alarm();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(storage.alarmAt).toBeNull();
  });

  it('rechecks the deadline if an enclosing transaction rolls back', async () => {
    const storage = new FakeStorage();
    const scheduler = new DurabilityScheduler({ context: contextFor(storage) });
    const source = scheduler.register(reminders);
    await vi.advanceTimersByTimeAsync(0);

    const add = () =>
      source.commit((sql) => {
        sql.exec('INSERT INTO reminders VALUES (?)', start + minute);
      });

    expect(() =>
      storage.transactionSync(() => {
        add();
        throw new Error('cancelled');
      })
    ).toThrow('cancelled');
    expect(reminders.nextAt(storage.sql)).toBeUndefined();
    expect(storage.alarmAt).toBeNull();

    add();
    await vi.advanceTimersByTimeAsync(0);
    expect(storage.alarmAt).toBe(start + minute);
  });

  it('restores a pending deadline on registration and runs near work from memory', async () => {
    const storage = new FakeStorage();
    const first = new DurabilityScheduler({ context: contextFor(storage) });

    first.register(reminders).commit((sql) => {
      sql.exec('INSERT INTO reminders VALUES (?)', start + minute);
    });

    await vi.advanceTimersByTimeAsync(0);
    vi.clearAllTimers();
    await storage.deleteAlarm();
    vi.setSystemTime(start + minute - 100);

    const next = new DurabilityScheduler({ context: contextFor(storage) });
    next.register(reminders);
    await vi.advanceTimersByTimeAsync(0);
    expect(storage.alarmAt).not.toBeNull();
    await vi.advanceTimersByTimeAsync(99);
    expect(reminders.nextAt(storage.sql)).toBe(start + minute);
    await vi.advanceTimersByTimeAsync(1);
    expect(reminders.nextAt(storage.sql)).toBeUndefined();
    expect(storage.alarmAt).toBeNull();
  });

  it('rolls back a failed pass with its outbox stage before retrying', async () => {
    const storage = new FakeStorage();
    const retry = vi.fn();

    const scheduler = new DurabilityScheduler({
      context: contextFor(storage),
      onAlarmRetry: retry,
    });

    const deliver = vi.fn(async () => undefined);

    const events = new DurabilityOutbox<string>({
      scheduler,
      mode: 'queue',
      deliver,
    });

    let fail = true;

    const source = scheduler.register({
      ...reminders,
      runDue(context) {
        reminders.runDue(context);
        events.stageSync('first', 'expired');

        if (fail) {
          throw new Error('failed after staging');
        }
      },
    });

    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    source.commit((sql) => {
      sql.exec('INSERT INTO reminders VALUES (?)', start + minute);
    });
    vi.setSystemTime(start + minute);
    await scheduler.alarm();
    expect(retry).toHaveBeenCalledOnce();
    expect(reminders.nextAt(storage.sql)).toBe(start + minute);
    expect(
      storage.sql.exec('SELECT * FROM durability_outbox_queue').toArray()
    ).toEqual([]);
    expect(storage.alarmAt).not.toBeNull();

    fail = false;
    await scheduler.alarm();
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledOnce();
    expect(reminders.nextAt(storage.sql)).toBeUndefined();
  });

  it('rejects duplicate IDs before running migrations and lets a failed registration retry', () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    const scheduler = new DurabilityScheduler({ context });

    expect(() =>
      scheduler.register({
        ...reminders,
        migrations: [{ name: 'bad', up: 'INVALID SQL', down: 'SELECT 1' }],
      })
    ).toThrow(/syntax error/u);
    scheduler.register(reminders);
    const other = new DurabilityScheduler({ context });

    expect(() => other.register({ ...reminders, migrations: [] })).toThrow(
      'already registered'
    );
    expect(reminders.nextAt(storage.sql)).toBeUndefined();
    expect(() => other.register({ ...reminders, id: 'not-an-id' })).toThrow(
      'source id'
    );
  });

  it('rolls back asynchronous writes and invalid deadlines', async () => {
    const storage = new FakeStorage();
    const scheduler = new DurabilityScheduler({ context: contextFor(storage) });
    const source = scheduler.register(reminders);
    await vi.advanceTimersByTimeAsync(0);

    expect(() =>
      source.commit((sql) => {
        sql.exec('INSERT INTO reminders VALUES (-1)');
      })
    ).toThrow('Invalid deadline');

    expect(() =>
      // @ts-expect-error a promise cannot represent a synchronous commit
      source.commit(async (sql) => {
        sql.exec('INSERT INTO reminders VALUES (42)');
      })
    ).toThrow('must be synchronous');
    expect(reminders.nextAt(storage.sql)).toBeUndefined();
    expect(storage.alarmAt).toBeNull();
  });

  it('rechecks the deadline if work changes while waiting for a shared permit', async () => {
    const storage = new FakeStorage();

    const scheduler = new DurabilityScheduler({
      context: contextFor(storage),
      alarmConcurrency: 1,
    });

    const runDue = vi.fn(reminders.runDue);
    const source = scheduler.register({ ...reminders, runDue });
    const engine = engineFor({ scheduler });
    const release = await engine.acquirePermit();

    source.commit((sql) => {
      sql.exec('INSERT INTO reminders VALUES (?)', start + minute);
    });
    vi.setSystemTime(start + minute);
    const pass = scheduler.alarm();
    expect(runDue).not.toHaveBeenCalled();

    source.commit((sql) => {
      sql.exec('UPDATE reminders SET due = ?', start + 2 * minute);
    });
    release();
    await pass;

    expect(runDue).not.toHaveBeenCalled();
    expect(storage.alarmAt).toBe(start + 2 * minute);
    vi.setSystemTime(start + 2 * minute);
    await scheduler.alarm();
    expect(runDue).toHaveBeenCalledOnce();
  });

  it('refuses writes and registrations as soon as destruction starts', async () => {
    const storage = new FakeStorage();
    const scheduler = new DurabilityScheduler({ context: contextFor(storage) });
    const source = scheduler.register(reminders);
    const destroying = scheduler.destroy();

    expect(() => source.commit(() => 1)).toThrow(DurabilityDestroyedError);
    expect(() => scheduler.register(reminders)).toThrow(
      DurabilityDestroyedError
    );
    await destroying;
  });
});
