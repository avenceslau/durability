import { env } from 'cloudflare:workers';
import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import { Engine } from '../../src/scheduler/index';

afterEach(() => {
  vi.useRealTimers();
});

function setupJobsEngine(
  storage: DurableObjectStorage,
  options: { nextTimerAt?: (sql: SqlStorage) => number | null } = {}
) {
  const checks: Promise<unknown>[] = [];

  const engine = new Engine(
    {
      storage,
      waitUntil: (check) => {
        checks.push(check);
      },
    },
    {}
  );

  storage.sql.exec('CREATE TABLE jobs (due INTEGER PRIMARY KEY)');
  engine.register({
    table: { name: 'jobs', key: 'due' },
    runDue: async () => undefined,
    nextPendingAt: (sql) =>
      sql
        .exec<{ due: number }>('SELECT due FROM jobs ORDER BY due LIMIT 1')
        .toArray()[0]?.due ?? null,
    ...options,
  });

  return { engine, checks };
}

function rollBack(
  storage: DurableObjectStorage,
  reason: string,
  write: () => void
): void {
  expect(() =>
    storage.transactionSync(() => {
      write();
      throw new Error(reason);
    })
  ).toThrow(reason);
}

it('keeps the physical deadline of a commit between two rolled-back savepoints after eviction', async () => {
  const stub = env.ALARM_TEST.get(env.ALARM_TEST.newUniqueId());

  const deadline = await runInDurableObject(stub, async (_, { storage }) => {
    const { engine, checks } = setupJobsEngine(storage);
    const due = Date.now() + 60_000;

    const insert = () =>
      engine.commit((sql) => {
        sql.exec('INSERT INTO jobs VALUES (?)', due);
      });

    rollBack(storage, 'undo insert', insert);
    insert();
    rollBack(storage, 'undo delete', () => {
      engine.commit((sql) => {
        sql.exec('DELETE FROM jobs');
      });
    });
    await Promise.all(checks);

    return due;
  });

  await evictDurableObject(stub);
  await runInDurableObject(stub, async (_, { storage }) => {
    expect(storage.sql.exec('SELECT due FROM jobs').one()).toEqual({
      due: deadline,
    });
    expect(await storage.getAlarm()).toBe(deadline);
  });
});

it('preserves an existing minimum-delay fallback across overlapping rolled-back commits and eviction', async () => {
  const stub = env.ALARM_TEST.get(env.ALARM_TEST.newUniqueId());

  const expected = await runInDurableObject(stub, async (_, { storage }) => {
    const { engine, checks } = setupJobsEngine(storage, {
      nextTimerAt: () => null,
    });

    vi.useFakeTimers({ toFake: ['Date'] });
    const origin = Date.now();
    const initialDue = origin + 12_000;
    engine.commit((sql) => {
      sql.exec('INSERT INTO jobs VALUES (?)', initialDue);
    });
    await Promise.all(checks);
    const alarmBefore = await storage.getAlarm();
    expect(alarmBefore).toBe(origin + 15_000);

    // At an unchanged time, a recomputed fallback would equal the preserved one.
    vi.setSystemTime(origin + 1_000);

    await engine.transaction((sql) => {
      sql.exec('INSERT INTO jobs VALUES (?)', origin + 200_000);
      queueMicrotask(() => {
        rollBack(storage, 'undo update', () => {
          engine.commit((inner) => {
            inner.exec(
              'UPDATE jobs SET due = ? WHERE due = ?',
              origin + 60_000,
              initialDue
            );
          });
        });
        rollBack(storage, 'undo delete', () => {
          engine.commit((inner) => {
            inner.exec('DELETE FROM jobs');
          });
        });
      });
    });
    await Promise.all(checks);

    return { alarmBefore, initialDue };
  });

  await evictDurableObject(stub);
  await runInDurableObject(stub, async (_, { storage }) => {
    expect(
      storage.sql
        .exec<{ due: number }>('SELECT MIN(due) AS due FROM jobs')
        .one()
    ).toEqual({
      due: expected.initialDue,
    });
    expect(await storage.getAlarm()).toBe(expected.alarmBefore);
  });
});
