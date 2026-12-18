import { exports as workers } from 'cloudflare:workers';
import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test';
import { expect, it } from 'vitest';
import { DurabilityScheduler } from '../../src';

function registerExpiry(context: DurableObjectState) {
  const scheduler = new DurabilityScheduler({ context });

  return scheduler.register({
    id: 'sessions',
    migrations: [
      {
        name: '001_sessions',
        up: 'CREATE TABLE sessions (expires_at INTEGER NOT NULL)',
        down: 'DROP TABLE sessions',
      },
    ],
    nextAt(sql) {
      return (
        sql
          .exec<{ due: number | null }>(
            'SELECT MIN(expires_at) AS due FROM sessions'
          )
          .one().due ?? undefined
      );
    },
    runDue({ sql, now }) {
      sql.exec('DELETE FROM sessions WHERE expires_at <= ?', now);
    },
  });
}

it('shares the application alarm with a library across eviction', async () => {
  const name = crypto.randomUUID();
  const stub = workers.ChannelsTestObject.getByName(name);
  const due = Date.now() + 60_000;

  await runInDurableObject(stub, async (_instance, state) => {
    const sessions = registerExpiry(state);

    sessions.commit((sql) => {
      sql.exec('INSERT INTO sessions VALUES (?)', due);
    });
    expect(await state.storage.getAlarm()).toBe(due);
  });

  await evictDurableObject(stub);
  const recovered = workers.ChannelsTestObject.getByName(name);

  await runInDurableObject(recovered, async (_instance, state) => {
    registerExpiry(state);
    expect(await state.storage.getAlarm()).toBe(due);
    // Make the persisted row due without sleeping for the alarm's physical delay.
    state.storage.sql.exec('UPDATE sessions SET expires_at = 0');
  });
  await runDurableObjectAlarm(recovered);

  await runInDurableObject(recovered, async (_instance, state) => {
    expect(state.storage.sql.exec('SELECT * FROM sessions').toArray()).toEqual(
      []
    );
    expect(await state.storage.getAlarm()).toBeNull();
  });
});
