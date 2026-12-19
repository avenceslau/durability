import { env } from 'cloudflare:workers';
import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { Engine } from '../../src/scheduler/index';

it('keeps the physical deadline of a commit between two rolled-back savepoints after eviction', async () => {
  const stub = env.ALARM_TEST.get(env.ALARM_TEST.newUniqueId());

  const deadline = await runInDurableObject(stub, async (_, { storage }) => {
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
          .toArray()[0]?.due,
    });
    const due = Date.now() + 60_000;

    const insert = () =>
      engine.commit((sql) => {
        sql.exec('INSERT INTO jobs VALUES (?)', due);
      });

    expect(() =>
      storage.transactionSync(() => {
        insert();
        throw new Error('undo insert');
      })
    ).toThrow('undo insert');
    insert();
    expect(() =>
      storage.transactionSync(() => {
        engine.commit((sql) => {
          sql.exec('DELETE FROM jobs');
        });
        throw new Error('undo delete');
      })
    ).toThrow('undo delete');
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
