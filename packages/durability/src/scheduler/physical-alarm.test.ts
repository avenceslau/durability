import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DurabilityScheduler } from '../index';
import { engineFor, type Engine } from './index';
import { contextFor, FakeStorage } from '../test-fakes';

const start = new Date('2026-01-01T00:00:00Z').getTime();
const minute = 60_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const flush = () => vi.advanceTimersByTimeAsync(0);

const setupCustomWorkScheduler = (
  runDue: () => Promise<void> = async () => undefined
) => {
  const storage = new FakeStorage();
  const scheduler = new DurabilityScheduler({ context: contextFor(storage) });
  const engine = engineFor({ scheduler });

  storage.sql.exec(
    'CREATE TABLE custom_work (channel TEXT, id INTEGER PRIMARY KEY, next_at INTEGER)'
  );
  engine.registerChannel({
    table: { name: 'custom_work', key: 'id' },
    channel: 'default',
    helper: 'Custom',
    runDue,
    nextPendingAt: (sql) =>
      sql
        .exec<{ next_at: number | null }>(
          'SELECT MIN(next_at) AS next_at FROM custom_work'
        )
        .one().next_at ?? undefined,
  });

  return { storage, scheduler, engine };
};

const add = (engine: Engine, id: number, nextAt: number): void =>
  engine.commit((sql) => {
    sql.exec('INSERT INTO custom_work VALUES (?, ?, ?)', 'default', id, nextAt);
  });

const ids = (storage: FakeStorage): number[] =>
  storage.sql
    .exec<{ id: number }>('SELECT id FROM custom_work ORDER BY id')
    .toArray()
    .map((row) => row.id);

describe('Engine.commit', () => {
  it('arms the alarm in the synchronous block that writes the row', () => {
    const { storage, engine } = setupCustomWorkScheduler();

    add(engine, 1, start + minute);

    expect(ids(storage)).toEqual([1]);
    expect(storage.alarmAt).toBe(start + minute);
  });

  it('writes no alarm when the one it armed already covers the new work', async () => {
    const { storage, engine } = setupCustomWorkScheduler();
    const setAlarm = vi.spyOn(storage, 'setAlarm');

    add(engine, 1, start + minute);
    add(engine, 2, start + 2 * minute);
    await flush();
    add(engine, 3, start + 3 * minute);

    expect(setAlarm).toHaveBeenCalledTimes(1);
    expect(storage.alarmAt).toBe(start + minute);
  });

  it('moves the alarm earlier for earlier work, never sooner than the minimum delay', () => {
    const { storage, engine } = setupCustomWorkScheduler();

    add(engine, 1, start + 10 * minute);
    add(engine, 2, start + minute);
    expect(storage.alarmAt).toBe(start + minute);

    add(engine, 3, start + 1_000);
    expect(storage.alarmAt).toBe(start + 15_000);
  });

  it('rolls back the rows and the alarm when the write throws', () => {
    const { storage, engine } = setupCustomWorkScheduler();

    add(engine, 1, start + 10 * minute);

    expect(() =>
      engine.commit((sql) => {
        sql.exec(
          'INSERT INTO custom_work VALUES (?, ?, ?)',
          'default',
          2,
          start + minute
        );
        throw new Error('write failed');
      })
    ).toThrow('write failed');

    expect(ids(storage)).toEqual([1]);
    expect(storage.alarmAt).toBe(start + 10 * minute);

    add(engine, 3, start + minute);
    expect(storage.alarmAt).toBe(start + minute);
  });

  it('arms once for a commit made inside another', () => {
    const { storage, engine } = setupCustomWorkScheduler();
    const setAlarm = vi.spyOn(storage, 'setAlarm');

    engine.commit((sql) => {
      sql.exec(
        'INSERT INTO custom_work VALUES (?, ?, ?)',
        'default',
        1,
        start + 2 * minute
      );
      add(engine, 2, start + minute);
    });

    expect(ids(storage)).toEqual([1, 2]);
    expect(setAlarm).toHaveBeenCalledTimes(1);
    expect(storage.alarmAt).toBe(start + minute);
  });

  it("arms again after the caller's transaction rolled the alarm back", async () => {
    const { storage, engine } = setupCustomWorkScheduler();
    // Attaching a helper reconciles once; let that pass before the rollback.
    await flush();

    expect(() =>
      storage.transactionSync(() => {
        add(engine, 1, start + minute);
        throw new Error('caller failed');
      })
    ).toThrow('caller failed');

    expect(ids(storage)).toEqual([]);
    expect(storage.alarmAt).toBeNull();

    add(engine, 2, start + minute);
    expect(storage.alarmAt).toBeNull();
    await flush();

    expect(ids(storage)).toEqual([2]);
    expect(storage.alarmAt).toBe(start + minute);
  });

  it('checks again when a rollback and commit follow an in-flight alarm read', async () => {
    const { storage, engine } = setupCustomWorkScheduler();
    await flush();

    const read = vi.spyOn(storage, 'getAlarm');
    add(engine, 1, start + minute);
    await Promise.resolve();
    expect(read).toHaveBeenCalledOnce();

    engine.commit((sql) => {
      sql.exec('DELETE FROM custom_work');
    });
    expect(storage.alarmAt).toBeNull();

    expect(() =>
      storage.transactionSync(() => {
        add(engine, 1, start + minute);
        throw new Error('caller failed');
      })
    ).toThrow('caller failed');

    add(engine, 2, start + minute);
    await flush();

    expect(ids(storage)).toEqual([2]);
    expect(storage.alarmAt).toBe(start + minute);
  });

  it.each([undefined, 3 * minute])(
    'keeps an earlier commit when reconciliation was about to schedule %s',
    async (later) => {
      const { storage, engine } = setupCustomWorkScheduler();
      add(engine, 1, start + 2 * minute);
      await flush();
      const setAlarm = vi.spyOn(storage, 'setAlarm');
      const deleteAlarm = vi.spyOn(storage, 'deleteAlarm');

      await engine.transaction((sql) => {
        // Run after getAlarm takes its snapshot but before its await resumes.
        queueMicrotask(() => add(engine, 2, start + minute));
        sql.exec('DELETE FROM custom_work');

        if (later !== undefined) {
          sql.exec(
            'INSERT INTO custom_work VALUES (?, ?, ?)',
            'default',
            3,
            start + later
          );
        }
      });
      await flush();

      expect(deleteAlarm).not.toHaveBeenCalled();
      expect(setAlarm).toHaveBeenCalledExactlyOnceWith(start + minute);
      expect(storage.alarmAt).toBe(start + minute);
      expect(engine.timer.pendingCount).toBe(0);
    }
  );

  it('does not push a new minimum-delay fallback later during an alarm read', async () => {
    const { storage, engine } = setupCustomWorkScheduler();
    await flush();
    await engine.transaction(() => {
      queueMicrotask(() => {
        add(engine, 1, start + 5_000);
        vi.setSystemTime(start + 1_000);
      });
    });
    await flush();
    expect(storage.alarmAt).toBe(start + 15_000);
  });

  it.each([
    { delay: 1_000, existing: false },
    { delay: minute, existing: false },
    { delay: minute, existing: true },
  ])(
    'repairs the deadline between two caller rollbacks (delay $delay, existing alarm $existing)',
    async ({ delay, existing }) => {
      const { storage, engine } = setupCustomWorkScheduler();

      if (existing) {
        add(engine, 3, start + 2 * minute);
      }

      await flush();
      const due = start + delay;

      expect(() =>
        storage.transactionSync(() => {
          add(engine, 1, due);
          throw new Error('undo insert');
        })
      ).toThrow('undo insert');
      add(engine, 2, due);
      expect(() =>
        storage.transactionSync(() => {
          engine.commit((sql) => {
            sql.exec('DELETE FROM custom_work WHERE id = 2');
          });
          throw new Error('undo delete');
        })
      ).toThrow('undo delete');
      await flush();

      expect(ids(storage)).toEqual(existing ? [2, 3] : [2]);
      expect(storage.alarmAt).toBe(Math.max(start + 15_000, due));
      expect(engine.timer.pendingCount).toBe(delay < 15_000 ? 1 : 0);
    }
  );

  it('restores an earlier timer on rollback even when both rows share the same alarm', async () => {
    const runDue = vi.fn(async () => {
      storage.sql.exec('DELETE FROM custom_work WHERE id = 1');
    });

    const { storage, engine } = setupCustomWorkScheduler(runDue);
    add(engine, 1, start + 1_000);
    add(engine, 2, start + 2_000);
    await flush();

    expect(() =>
      storage.transactionSync(() => {
        engine.commit((sql) => {
          sql.exec('DELETE FROM custom_work WHERE id = 1');
        });
        throw new Error('caller failed');
      })
    ).toThrow('caller failed');

    expect(storage.alarmAt).toBe(start + 15_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runDue).toHaveBeenCalledOnce();
    expect(ids(storage)).toEqual([2]);
  });

  it('deletes the alarm when the last work is removed outside an alarm run', () => {
    const { storage, engine } = setupCustomWorkScheduler();

    add(engine, 1, start + minute);
    engine.commit((sql) => {
      sql.exec('DELETE FROM custom_work');
    });

    expect(storage.alarmAt).toBeNull();
  });

  it('leaves the alarm alone while an alarm handler runs', async () => {
    let release: (() => void) | undefined;

    const { storage, scheduler, engine } = setupCustomWorkScheduler(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );

    add(engine, 1, start);
    const armed = storage.alarmAt;
    const deleteAlarm = vi.spyOn(storage, 'deleteAlarm');
    const setAlarm = vi.spyOn(storage, 'setAlarm');

    await vi.advanceTimersByTimeAsync(15_000);
    const run = scheduler.alarm();
    await flush();

    add(engine, 2, start + 30_000);
    expect(setAlarm).not.toHaveBeenCalled();

    engine.commit((sql) => {
      sql.exec('DELETE FROM custom_work');
    });
    expect(deleteAlarm).not.toHaveBeenCalled();
    expect(storage.alarmAt).toBe(armed);

    release?.();
    await run;
    expect(storage.alarmAt).toBeNull();
  });
});
