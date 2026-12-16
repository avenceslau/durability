import { afterEach, beforeEach, expect, vi } from 'vitest';
import type { Json } from '../serialization';
import type { FakeStorage } from '../test-fakes';

export const start = new Date('2026-01-01T00:00:00Z').getTime();

export const minute = 60_000;

/** Runs each test on fake timers from `start`, then restores real timers and mocks. */
export const useFakeClockInEachTest = (): void => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(start);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
};

/** Lets pending microtasks and zero-delay timers run. */
export const flush = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);

export const advance = (ms: number): Promise<unknown> =>
  vi.advanceTimersByTimeAsync(ms);

/**
 * Drops what only the object instance held: its in-memory timers. Helpers
 * built afterwards over the same storage are the next instance.
 */
export const evict = (): void => {
  // Clearing the timers also resets the fake clock.
  const now = Date.now();
  vi.clearAllTimers();
  vi.setSystemTime(now);
};

export type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
};

export const deferred = <T = void>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;

  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });

  return { promise, resolve, reject };
};

type Row = Record<string, SqlStorageValue>;

export const rows = (storage: FakeStorage, table: string): Row[] =>
  storage.sql.exec(`SELECT * FROM ${table}`).toArray();

export const storedMachine = (
  storage: FakeStorage,
  key = ''
): Row | undefined =>
  storage.sql
    .exec('SELECT * FROM durability_machines WHERE key = ?', key)
    .toArray()[0];

export const storedSnapshot = (storage: FakeStorage, key?: string): Json =>
  JSON.parse(String(storedMachine(storage, key)?.['snapshot']));

export const inRolledBackTransaction = (
  storage: FakeStorage,
  body: () => void
): void => {
  expect(() =>
    storage.transactionSync(() => {
      body();
      throw new Error('rolled back');
    })
  ).toThrow('rolled back');
};

/** XState's keys of the stored timers, earliest first. */
export const storedTimers = (storage: FakeStorage): string[] =>
  storage.sql
    .exec<{ timer: string }>(
      'SELECT timer FROM durability_machine_timers ORDER BY due_at, timer'
    )
    .toArray()
    .map((row) => row.timer);

const writeStatement =
  /^\s*(?:INSERT(?:\s+OR\s+REPLACE)?|UPDATE|DELETE)\s+(?:INTO\s+|FROM\s+)?(?<table>\w+)/i;

export type Writes = {
  /** Rows changed per table since the last `reset`. */
  rows: () => Record<string, number>;
  total: () => number;
  setAlarms: () => number;
  reset: () => void;
};

/** Counts the rows each write statement changes and the alarm writes. */
export const countWrites = (storage: FakeStorage): Writes => {
  const sql = storage.sql;
  const exec = sql.exec.bind(sql);
  let changed: Record<string, number> = {};
  let alarms = 0;

  vi.spyOn(sql, 'exec').mockImplementation((query, ...bindings) => {
    const cursor = exec(query, ...bindings);
    const table = writeStatement.exec(query)?.groups?.['table'];

    if (table !== undefined) {
      const { count } = exec<{ count: number }>(
        'SELECT changes() AS count'
      ).one();

      if (count > 0) {
        changed[table] = (changed[table] ?? 0) + count;
      }
    }

    return cursor;
  });

  const setAlarm = storage.setAlarm.bind(storage);

  vi.spyOn(storage, 'setAlarm').mockImplementation((time) => {
    alarms += 1;

    return setAlarm(time);
  });

  const deleteAlarm = storage.deleteAlarm.bind(storage);

  vi.spyOn(storage, 'deleteAlarm').mockImplementation(() => {
    alarms += 1;

    return deleteAlarm();
  });

  return {
    rows: () => ({ ...changed }),
    total: () => Object.values(changed).reduce((sum, count) => sum + count, 0),
    setAlarms: () => alarms,
    reset: () => {
      changed = {};
      alarms = 0;
    },
  };
};
