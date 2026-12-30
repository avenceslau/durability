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
        .one().next_at,
  });

  return { storage, scheduler, engine };
};

const insertWork = (sql: SqlStorage, id: number, nextAt: number): void => {
  sql.exec('INSERT INTO custom_work VALUES (?, ?, ?)', 'default', id, nextAt);
};

const add = (engine: Engine, id: number, nextAt: number): void =>
  engine.commit((sql) => {
    insertWork(sql, id, nextAt);
  });

const ids = (storage: FakeStorage): number[] =>
  storage.sql
    .exec<{ id: number }>('SELECT id FROM custom_work ORDER BY id')
    .toArray()
    .map((row) => row.id);

function pause() {
  let release!: () => void;

  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });

  return { promise, release };
}

function setupFailingAlarmPass(onCustomWork: () => Promise<void>) {
  const setup = setupCustomWorkScheduler(onCustomWork);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  setup.storage.sql.exec('CREATE TABLE failing_work (id INTEGER PRIMARY KEY)');
  setup.engine.register({
    table: { name: 'failing_work', key: 'id' },
    runDue: async () => {
      await Promise.resolve();
      throw new Error('participant failed');
    },
    nextPendingAt: () => null,
  });

  return setup;
}

function rollBack(storage: FakeStorage, write: () => void): void {
  expect(() =>
    storage.transactionSync(() => {
      write();
      throw new Error('caller failed');
    })
  ).toThrow('caller failed');
}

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

    rollBack(storage, () => {
      add(engine, 1, start + minute);
    });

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

    rollBack(storage, () => {
      add(engine, 1, start + minute);
    });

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

  it.each([
    { stored: null, expected: 16_000 },
    { stored: 15_000, expected: 15_000 },
    { stored: 16_000, expected: 16_000 },
    { stored: 60_000, expected: 16_000 },
  ])(
    'keeps a valid alarm or computes a new one at reconciliation (stored: $stored)',
    async ({ stored, expected }) => {
      const { storage, engine } = setupCustomWorkScheduler();

      if (stored !== null) {
        add(engine, 1, start + stored);
      }

      await flush();
      expect(storage.alarmAt).toBe(stored === null ? null : start + stored);
      const setAlarm = vi.spyOn(storage, 'setAlarm');
      await engine.transaction(() => {
        queueMicrotask(() => {
          add(engine, 2, start + 5_000);
          vi.setSystemTime(start + 1_000);
        });
      });

      expect(storage.alarmAt).toBe(start + expected);
      expect(setAlarm).toHaveBeenCalledTimes(stored === expected ? 0 : 1);
      expect(engine.timer.pendingCount).toBe(1);
    }
  );

  it('keeps an existing minimum-delay fallback across overlapping rolled-back commits', async () => {
    const { storage, engine } = setupCustomWorkScheduler();
    add(engine, 1, start + 12_000);
    await flush();
    expect(storage.alarmAt).toBe(start + 15_000);

    vi.setSystemTime(start + 1_000);
    const getAlarm = vi.spyOn(storage, 'getAlarm');
    const setAlarm = vi.spyOn(storage, 'setAlarm');
    const deleteAlarm = vi.spyOn(storage, 'deleteAlarm');

    await engine.transaction((sql) => {
      insertWork(sql, 2, start + 200_000);
      queueMicrotask(() => {
        rollBack(storage, () => {
          engine.commit((inner) => {
            inner.exec(
              'UPDATE custom_work SET next_at = ? WHERE id = 1',
              start + minute
            );
          });
        });
        rollBack(storage, () => {
          engine.commit((inner) => {
            inner.exec('DELETE FROM custom_work');
          });
        });
      });
    });

    expect(getAlarm).toHaveBeenCalledOnce();
    expect(setAlarm).not.toHaveBeenCalled();
    expect(deleteAlarm).not.toHaveBeenCalled();
    expect(storage.alarmAt).toBe(start + 15_000);
  });

  it('ignores a rolled-back overlapping commit when computing a new minimum-delay fallback', async () => {
    const { storage, engine } = setupCustomWorkScheduler();
    await flush();

    await engine.transaction((sql) => {
      insertWork(sql, 1, start + 5_000);
      queueMicrotask(() => {
        rollBack(storage, () => {
          add(engine, 2, start + 5_000);
        });
        vi.setSystemTime(start + 1_000);
      });
    });

    expect(ids(storage)).toEqual([1]);
    expect(storage.alarmAt).toBe(start + 16_000);
  });

  it('tracks the latest surviving deadline across multiple overlapping commits and clock ticks', async () => {
    const { storage, engine } = setupCustomWorkScheduler();
    await flush();

    await engine.transaction(() => {
      queueMicrotask(() => {
        add(engine, 1, start + 5_000);
        vi.setSystemTime(start + 1_000);
        engine.commit((sql) => {
          sql.exec('DELETE FROM custom_work WHERE id = 1');
          insertWork(sql, 2, start + 15_500);
        });
        vi.setSystemTime(start + 2_000);
      });
    });

    expect(ids(storage)).toEqual([2]);
    expect(storage.alarmAt).toBe(start + 17_000);
  });

  it('releases alarm-read ownership when the outer transaction fails after an overlapping commit', async () => {
    const { storage, engine } = setupCustomWorkScheduler();
    await flush();

    vi.spyOn(storage, 'getAlarm').mockImplementationOnce(async () => {
      await Promise.resolve();
      throw new Error('alarm read failed');
    });

    await expect(
      engine.transaction(() => {
        queueMicrotask(() => {
          add(engine, 1, start + minute);
        });
      })
    ).rejects.toThrow('alarm read failed');

    expect(ids(storage)).toEqual([]);
    expect(storage.alarmAt).toBeNull();

    add(engine, 2, start + minute);
    expect(ids(storage)).toEqual([2]);
    expect(storage.alarmAt).toBe(start + minute);
  });

  it.each([
    { abort: false, failRetry: false },
    { abort: true, failRetry: false },
    { abort: false, failRetry: true },
  ])(
    'keeps a wake after participant failure (abort: $abort, retry write fails: $failRetry)',
    async ({ abort, failRetry }) => {
      const { storage, scheduler, engine } = setupFailingAlarmPass(async () => {
        await engine.transaction((sql) => {
          sql.exec('DELETE FROM custom_work');
        });
      });

      add(engine, 1, start + minute);
      await flush();

      const { promise: read, release } = pause();
      const setAlarm = vi.spyOn(storage, 'setAlarm');
      vi.spyOn(storage, 'getAlarm').mockImplementationOnce(async () => {
        await read;

        if (abort) {
          throw new Error('alarm read failed');
        }

        return storage.alarmAt;
      });

      if (failRetry) {
        setAlarm.mockRejectedValueOnce(new Error('retry write failed'));
      }

      const run = scheduler.alarm();
      await flush();
      expect(setAlarm).not.toHaveBeenCalled();
      release();

      const [result] = await Promise.allSettled([run]);
      expect(result).toEqual(
        failRetry
          ? { status: 'rejected', reason: new Error('participant failed') }
          : { status: 'fulfilled', value: undefined }
      );
      expect(storage.alarmAt).toBe(start + (failRetry ? minute : 15_000));
      expect(ids(storage)).toEqual(abort ? [1] : []);
    }
  );

  it('does not restore a cancelled deadline after a nested insert rolls back', async () => {
    const { storage, engine } = setupCustomWorkScheduler();
    add(engine, 1, start + minute);
    await flush();

    await engine.transaction((sql) => {
      sql.exec('DELETE FROM custom_work');
      queueMicrotask(() =>
        rollBack(storage, () => add(engine, 2, start + minute))
      );
    });

    expect(ids(storage)).toEqual([]);
    expect(storage.alarmAt).toBeNull();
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

      rollBack(storage, () => {
        add(engine, 1, due);
      });
      add(engine, 2, due);
      rollBack(storage, () => {
        engine.commit((sql) => {
          sql.exec('DELETE FROM custom_work WHERE id = 2');
        });
      });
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

    rollBack(storage, () => {
      engine.commit((sql) => {
        sql.exec('DELETE FROM custom_work WHERE id = 1');
      });
    });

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

  it('retries and releases redelivery protection when handoff timer cancellation throws', async () => {
    const { storage, scheduler, engine } = setupCustomWorkScheduler();
    await flush();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const pass = scheduler.alarm();
    engine.timer.schedule(() => undefined, 60 * minute);
    vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce(() => {
      throw new Error('cannot schedule the next timer');
    });

    await pass;
    expect(storage.alarmAt).toBe(start + 15_000);

    await engine.scheduleNextAlarm();
    expect(storage.alarmAt).toBeNull();
  });

  it('skips a redelivery fallback queued behind a transaction when destruction starts', async () => {
    const report = vi.spyOn(console, 'error');
    const runDue = vi.fn(async () => undefined);
    const { storage, scheduler, engine } = setupCustomWorkScheduler(runDue);
    await flush();

    const { promise, release } = pause();
    storage.transactionCommitBarrier = promise;
    const setAlarm = vi.spyOn(storage, 'setAlarm');
    const transaction = engine.transaction(() => undefined);

    const run = scheduler.alarm({
      isRetry: true,
      retryCount: 1,
      scheduledTime: start,
    });

    await flush();
    const destroyed = scheduler.destroy();
    release();
    await Promise.all([transaction, run, destroyed]);

    expect(setAlarm).not.toHaveBeenCalled();
    expect(runDue).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
    expect(storage.alarmAt).toBeNull();
  });

  it.each([false, true])(
    'leaves the alarm alone while an alarm handler runs (nested: %s)',
    async (nested) => {
      const { promise: running, release } = pause();

      const { storage, scheduler, engine } = setupCustomWorkScheduler(
        () => running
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

      const cancel = () =>
        engine.commit((sql) => {
          sql.exec('DELETE FROM custom_work');
        });

      if (nested) {
        await engine.transaction(() => queueMicrotask(cancel));
      } else {
        cancel();
      }

      expect(deleteAlarm).not.toHaveBeenCalled();
      expect(storage.alarmAt).toBe(armed);

      release();
      await run;
      expect(storage.alarmAt).toBeNull();
    }
  );
});

describe('work handed over to the next alarm', () => {
  const nextHour = start + 60 * minute;

  const setNextAt = (sql: SqlStorage, nextAt: number): void => {
    sql.exec('UPDATE custom_work SET next_at = ?', nextAt);
  };

  const deliverAlarm = (
    storage: FakeStorage,
    scheduler: DurabilityScheduler
  ): Promise<void> => {
    storage.alarmAt = null;

    return scheduler.alarm();
  };

  const setupHeldWork = () => {
    const { promise: working, release } = pause();

    const setup = setupCustomWorkScheduler(() => working);
    add(setup.engine, 1, start + minute);

    return { ...setup, release };
  };

  const setupHandedOverWork = async () => {
    const setup = setupHeldWork();
    const pass = deliverAlarm(setup.storage, setup.scheduler);
    await vi.advanceTimersByTimeAsync(14 * minute);
    await pass;

    return { ...setup, handoverAlarm: Date.now() + 15_000 };
  };

  it.each([
    {
      write: 'a transaction',
      act: (engine: Engine) =>
        engine.transaction((sql) => setNextAt(sql, nextHour)),
    },
    {
      write: 'a synchronous commit',
      act: (engine: Engine) => engine.commit((sql) => setNextAt(sql, nextHour)),
    },
    {
      write: 'a commit that removes the last row',
      act: (engine: Engine) =>
        engine.commit((sql) => {
          sql.exec('DELETE FROM custom_work');
        }),
    },
    {
      write: 'a commit the caller rolls back',
      act: (engine: Engine, storage: FakeStorage) => {
        setNextAt(storage.sql, nextHour);
        rollBack(storage, () => add(engine, 2, start));
      },
    },
  ])('keeps the handover alarm through $write', async ({ act }) => {
    const { storage, engine, handoverAlarm } = await setupHandedOverWork();
    const setAlarm = vi.spyOn(storage, 'setAlarm');

    await act(engine, storage);
    expect(storage.alarmAt).toBe(handoverAlarm);
    await flush();

    expect(storage.alarmAt).toBe(handoverAlarm);
    expect(setAlarm).not.toHaveBeenCalled();
  });

  it('keeps the handover alarm while an in-memory timer pass joins the work', async () => {
    const { storage, engine, handoverAlarm } = await setupHandedOverWork();

    await engine.transaction((sql) => setNextAt(sql, Date.now() + 1_000));
    await vi.advanceTimersByTimeAsync(1_000);
    await engine.transaction((sql) => setNextAt(sql, nextHour));

    expect(storage.alarmAt).toBe(handoverAlarm);
  });

  it('follows pending work again once the handed over work settles', async () => {
    const { storage, engine, release } = await setupHandedOverWork();

    release();
    await flush();
    await engine.transaction((sql) => setNextAt(sql, nextHour));

    expect(storage.alarmAt).toBe(nextHour);
  });

  it('arms an alarm at the next write when both the handover and its fallback fail', async () => {
    const { storage, scheduler, engine } = setupHeldWork();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const pass = deliverAlarm(storage, scheduler);
    await flush();
    vi.spyOn(storage, 'setAlarm')
      .mockRejectedValueOnce(new Error('storage failed'))
      .mockRejectedValueOnce(new Error('storage failed'));

    const [result] = await Promise.allSettled([
      pass,
      vi.advanceTimersByTimeAsync(14 * minute),
    ]);

    expect(result).toEqual({
      status: 'rejected',
      reason: new Error('storage failed'),
    });
    expect(storage.alarmAt).toBeNull();

    await engine.transaction((sql) => setNextAt(sql, nextHour));

    expect(storage.alarmAt).toBe(Date.now() + 15_000);
  });

  it('keeps the fallback alarm of a failed pass while its other work runs', async () => {
    const { promise: working, release } = pause();
    const { storage, scheduler, engine } = setupFailingAlarmPass(() => working);
    add(engine, 1, start);
    await deliverAlarm(storage, scheduler);
    expect(storage.alarmAt).toBe(start + 15_000);

    await engine.transaction((sql) => setNextAt(sql, nextHour));
    expect(storage.alarmAt).toBe(start + 15_000);

    release();
    await flush();
    await engine.transaction(() => undefined);
    expect(storage.alarmAt).toBe(nextHour);
  });

  it('leaves no alarm behind when the object is destroyed after a handover', async () => {
    const { storage, scheduler, engine, release } = await setupHandedOverWork();

    await scheduler.destroy();
    release();
    await engine.scheduleNextAlarm();
    await flush();

    expect(storage.alarmAt).toBeNull();
  });
});
