import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from 'vitest';
import {
  DurabilityAlarms,
  DurabilityDestroyedError,
  DurabilityScheduler,
  type DurableMigrations,
} from '../index';
import { DurabilityOutbox } from '../experimental';
import { contextFor, FakeStorage } from '../test-fakes';
import { engineFor } from './index';

const start = 1_800_000_000_000;
const minute = 60_000;

const migrations = [
  {
    name: '001_create',
    up: 'CREATE TABLE reminders (channel TEXT PRIMARY KEY, due INTEGER NOT NULL)',
    down: 'DROP TABLE reminders',
  },
] satisfies DurableMigrations;

function deadline({ sql, channel }: { sql: SqlStorage; channel: string }) {
  return sql
    .exec<{ due: number }>(
      'SELECT due FROM reminders WHERE channel = ?',
      channel
    )
    .toArray()[0]?.due;
}

function defineReminders(onDue: (channel: string) => void = () => undefined) {
  return DurabilityScheduler.define({
    name: 'reminders',
    migrations,
    defaults: { delayMs: minute },
    queries: { deadline },
    mutations: {
      schedule({ sql, channel, now, options }, delay = options.delayMs) {
        const due = now + delay;
        sql.exec(
          'INSERT OR REPLACE INTO reminders VALUES (?, ?)',
          channel,
          due
        );

        return due;
      },
    },
    schedule: {
      next: deadline,
      run({ sql, channel, now }) {
        sql.exec(
          'DELETE FROM reminders WHERE channel = ? AND due <= ?',
          channel,
          now
        );
        onDue(channel);
      },
    },
  });
}

const Reminders = defineReminders();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('DurabilityScheduler.define', () => {
  it('infers constructor options and exposes only the caller arguments', () => {
    const storage = new FakeStorage();
    const scheduler = new DurabilityScheduler({ context: contextFor(storage) });
    const reminders = new Reminders({ scheduler });

    expect(reminders).toBeInstanceOf(Reminders);
    expectTypeOf(reminders.schedule).toEqualTypeOf<
      (delay?: number) => number
    >();
    expectTypeOf(reminders.deadline).toEqualTypeOf<() => number | undefined>();
    expectTypeOf<
      ConstructorParameters<typeof Reminders>[0]['delayMs']
    >().toEqualTypeOf<number | undefined>();
    expect(reminders.schedule()).toBe(start + minute);
    const writes = vi.spyOn(storage, 'transactionSync');
    expect(reminders.deadline()).toBe(start + minute);
    expect(writes).not.toHaveBeenCalled();
  });

  it('shares one schema and the physical alarm across two channels and a named alarm', async () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    const scheduler = new DurabilityScheduler({ context });
    const cleanup = vi.fn(async () => undefined);
    const alarms = new DurabilityAlarms({ context, handlers: { cleanup } });
    const users = new Reminders({ scheduler, channel: 'users' });

    const admin = new Reminders({
      scheduler: new DurabilityScheduler({ context }),
      channel: 'admin',
      delayMs: minute / 2,
    });

    await alarms.cleanup(start + 2 * minute);
    users.schedule();
    admin.schedule();
    expect(storage.alarmAt).toBe(start + minute / 2);
    await scheduler.alarm();
    expect(admin.deadline()).toBe(start + minute / 2);

    vi.setSystemTime(start + minute / 2);
    await alarms.alarm();
    expect(admin.deadline()).toBeUndefined();
    expect(users.deadline()).toBe(start + minute);
    expect(storage.alarmAt).toBe(start + minute);

    vi.setSystemTime(start + minute);
    await scheduler.alarm();
    expect(users.deadline()).toBeUndefined();
    expect(cleanup).not.toHaveBeenCalled();
    expect(storage.alarmAt).toBe(start + 2 * minute);

    vi.setSystemTime(start + 2 * minute);
    await scheduler.alarm();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(storage.alarmAt).toBeNull();
  });

  it('commits unscheduled primitives and rolls back across primitives', async () => {
    const storage = new FakeStorage();
    const scheduler = new DurabilityScheduler({ context: contextFor(storage) });

    const Counter = DurabilityScheduler.define({
      name: 'counter',
      migrations: [
        {
          name: '001_create',
          up: 'CREATE TABLE counts (value INTEGER); INSERT INTO counts VALUES (0);',
          down: 'DROP TABLE counts;',
        },
      ],
      mutations: {
        increment({ sql }) {
          return sql
            .exec<{ value: number }>(
              'UPDATE counts SET value = value + 1 RETURNING value'
            )
            .one().value;
        },
      },
    });

    const counter = new Counter({ scheduler });
    const reminders = new Reminders({ scheduler });
    await vi.advanceTimersByTimeAsync(0);
    expect(counter.increment()).toBe(1);
    expect(storage.alarmAt).toBeNull();

    expect(() =>
      storage.transactionSync(() => {
        reminders.schedule();
        counter.increment();
        throw new Error('cancelled');
      })
    ).toThrow('cancelled');

    expect(reminders.deadline()).toBeUndefined();
    expect(counter.increment()).toBe(2);
    expect(storage.alarmAt).toBeNull();
    reminders.schedule();
    await vi.advanceTimersByTimeAsync(0);
    expect(storage.alarmAt).toBe(start + minute);
  });

  it('restores a pending deadline on construction and runs near work from memory', async () => {
    const storage = new FakeStorage();
    const scheduler = new DurabilityScheduler({ context: contextFor(storage) });
    new Reminders({ scheduler }).schedule();
    await vi.advanceTimersByTimeAsync(0);
    vi.clearAllTimers();
    await storage.deleteAlarm();
    vi.setSystemTime(start + minute - 100);

    const next = new DurabilityScheduler({ context: contextFor(storage) });
    const restored = new Reminders({ scheduler: next });
    await vi.advanceTimersByTimeAsync(0);
    expect(storage.alarmAt).not.toBeNull();
    await vi.advanceTimersByTimeAsync(99);
    expect(restored.deadline()).toBe(start + minute);
    await vi.advanceTimersByTimeAsync(1);
    expect(restored.deadline()).toBeUndefined();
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

    const Notices = defineReminders((channel) => {
      events.stageSync(channel, 'expired');

      if (fail) {
        throw new Error('failed after staging');
      }
    });

    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const notices = new Notices({ scheduler });
    notices.schedule();
    vi.setSystemTime(start + minute);
    await scheduler.alarm();
    expect(retry).toHaveBeenCalledOnce();
    expect(notices.deadline()).toBe(start + minute);
    expect(
      storage.sql.exec('SELECT * FROM durability_outbox_queue').toArray()
    ).toEqual([]);
    expect(storage.alarmAt).not.toBeNull();

    fail = false;
    await scheduler.alarm();
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledOnce();
    expect(notices.deadline()).toBeUndefined();
  });

  it('rejects duplicate channels and competing definitions before touching their schemas', () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    const scheduler = new DurabilityScheduler({ context });
    const reminders = new Reminders({ scheduler });
    const other = new DurabilityScheduler({ context });

    expect(() => new Reminders({ scheduler: other })).toThrow(
      'already attached'
    );

    const Other = DurabilityScheduler.define({
      name: 'reminders',
      migrations: [],
    });

    expect(() => new Other({ scheduler, channel: 'other' })).toThrow(
      'Another primitive'
    );
    expect(reminders.deadline()).toBeUndefined();
  });

  it('does not reserve a name or channel after a failed migration', () => {
    const scheduler = new DurabilityScheduler({
      context: contextFor(new FakeStorage()),
    });

    const Broken = DurabilityScheduler.define({
      name: 'reminders',
      migrations: [{ name: 'bad', up: 'INVALID SQL', down: 'SELECT 1' }],
    });

    expect(() => new Broken({ scheduler })).toThrow(/syntax error/u);
    expect(new Reminders({ scheduler }).schedule()).toBe(start + minute);
  });

  it('rejects reserved options, conflicting methods and unsafe schema names', () => {
    expect(() => DurabilityScheduler.define({ name: 'not-an-id' })).toThrow(
      'Primitive name'
    );
    expect(() =>
      DurabilityScheduler.define({
        name: 'example',
        defaults: { channel: 'bad' },
      })
    ).toThrow('Defaults cannot override');
    expect(() =>
      DurabilityScheduler.define({
        name: 'example',
        queries: { then: () => 1 },
      })
    ).toThrow('Reserved');
    expect(() =>
      DurabilityScheduler.define({
        name: 'example',
        queries: { read: () => 1 },
        mutations: { read: () => 2 },
      })
    ).toThrow('Duplicate');
  });

  it('rejects promises at the callback boundary and rolls back synchronous writes', () => {
    const storage = new FakeStorage();
    const scheduler = new DurabilityScheduler({ context: contextFor(storage) });

    const InvalidQuery = DurabilityScheduler.define({
      name: 'invalid_query',
      queries: {
        // @ts-expect-error untyped callbacks may return promises
        read: async () => 1,
      },
    });

    const InvalidMutation = DurabilityScheduler.define({
      name: 'invalid_mutation',
      migrations,
      mutations: {
        // @ts-expect-error a promise cannot represent a synchronous mutation
        write: async ({ sql }: { sql: SqlStorage }) => {
          sql.exec("INSERT INTO reminders VALUES ('default', 42)");
        },
      },
    });

    const query = new InvalidQuery({ scheduler });
    const mutation = new InvalidMutation({ scheduler });
    expect(() => query.read()).toThrow('must be synchronous');
    expect(() => mutation.write()).toThrow('must be synchronous');
    expect(storage.sql.exec('SELECT * FROM reminders').toArray()).toEqual([]);
  });

  it('rolls back a write that produces an invalid deadline', () => {
    const scheduler = new DurabilityScheduler({
      context: contextFor(new FakeStorage()),
    });

    const reminders = new Reminders({ scheduler });
    expect(() => reminders.schedule(-start - 1)).toThrow('Invalid deadline');
    expect(() => reminders.schedule(0.5)).toThrow('Invalid deadline');
    expect(() => reminders.schedule(Number.POSITIVE_INFINITY)).toThrow(
      'Invalid deadline'
    );
    expect(reminders.deadline()).toBeUndefined();
  });

  it('treats null from SQL MIN as idle on empty tables and after work completes without retrying', async () => {
    const storage = new FakeStorage();
    const retry = vi.fn();

    const errors = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    const scheduler = new DurabilityScheduler({
      context: contextFor(storage),
      onAlarmRetry: retry,
    });

    const earliest = ({ sql, channel }: { sql: SqlStorage; channel: string }) =>
      sql
        .exec<{ due: number | null }>(
          'SELECT MIN(due) AS due FROM reminders WHERE channel = ?',
          channel
        )
        .one().due;

    const NullableReminders = DurabilityScheduler.define({
      name: 'nullable_reminders',
      migrations,
      queries: { deadline: earliest },
      mutations: {
        schedule({ sql, channel }, due: number) {
          sql.exec(
            'INSERT OR REPLACE INTO reminders VALUES (?, ?)',
            channel,
            due
          );
        },
      },
      schedule: {
        next: earliest,
        run({ sql, channel, now }) {
          sql.exec(
            'DELETE FROM reminders WHERE channel = ? AND due <= ?',
            channel,
            now
          );
        },
      },
    });

    const reminders = new NullableReminders({ scheduler });
    expect(reminders.deadline()).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(storage.alarmAt).toBeNull();
    expect(retry).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();

    reminders.schedule(start + minute);
    expect(reminders.deadline()).toBe(start + minute);
    expect(storage.alarmAt).toBe(start + minute);

    vi.setSystemTime(start + minute);
    await scheduler.alarm();
    await vi.advanceTimersByTimeAsync(0);
    expect(reminders.deadline()).toBeNull();
    expect(storage.alarmAt).toBeNull();
    expect(retry).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  });

  it('rechecks the deadline if work changes while waiting for a shared permit', async () => {
    const storage = new FakeStorage();

    const scheduler = new DurabilityScheduler({
      context: contextFor(storage),
      alarmConcurrency: 1,
    });

    const run = vi.fn();
    const Timers = defineReminders(run);
    const timers = new Timers({ scheduler });
    const release = await engineFor({ scheduler }).acquirePermit();

    timers.schedule();
    vi.setSystemTime(start + minute);
    const pass = scheduler.alarm();
    expect(run).not.toHaveBeenCalled();

    timers.schedule();
    release();
    await pass;

    expect(run).not.toHaveBeenCalled();
    expect(storage.alarmAt).toBe(start + 2 * minute);
    vi.setSystemTime(start + 2 * minute);
    await scheduler.alarm();
    expect(run).toHaveBeenCalledOnce();
  });

  it('refuses queries, mutations and construction as soon as destruction starts', async () => {
    const scheduler = new DurabilityScheduler({
      context: contextFor(new FakeStorage()),
    });

    const reminders = new Reminders({ scheduler });
    const destroying = scheduler.destroy();

    expect(() => reminders.deadline()).toThrow(DurabilityDestroyedError);
    expect(() => reminders.schedule()).toThrow(DurabilityDestroyedError);
    expect(() => new Reminders({ scheduler })).toThrow(
      DurabilityDestroyedError
    );
    await destroying;
  });

  it('attaches a custom primitive without opening a migration transaction when current', () => {
    const storage = new FakeStorage();
    const first = new DurabilityScheduler({ context: contextFor(storage) });
    const initial = new Reminders({ scheduler: first });
    expect(initial.deadline()).toBeUndefined();

    const transactionSync = vi.spyOn(storage, 'transactionSync');
    const exec = vi.spyOn(storage.sql, 'exec');
    const revived = new DurabilityScheduler({ context: contextFor(storage) });
    const reattached = new Reminders({ scheduler: revived });

    expect(reattached.deadline()).toBeUndefined();
    expect(transactionSync).not.toHaveBeenCalled();
    expect(
      exec.mock.calls
        .map(([query]) => query.trim())
        .filter((query) =>
          query.includes('durability_source_reminders_migrations')
        )
    ).toEqual([
      'SELECT capability, name, down FROM durability_source_reminders_migrations',
    ]);
  });
});
