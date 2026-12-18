import { exports as workers } from 'cloudflare:workers';
import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test';
import { expect, it } from 'vitest';
import { DurabilityScheduler } from '../../src';

function deadline({ sql }: { sql: SqlStorage }) {
  return (
    sql
      .exec<{ due: number | null }>(
        'SELECT MIN(expires_at) AS due FROM sessions'
      )
      .one().due ?? undefined
  );
}

const Sessions = DurabilityScheduler.define({
  name: 'sessions',
  migrations: [
    {
      name: '001_sessions',
      up: 'CREATE TABLE sessions (expires_at INTEGER NOT NULL)',
      down: 'DROP TABLE sessions',
    },
  ],
  queries: { deadline },
  mutations: {
    create({ sql }, due: number) {
      sql.exec('INSERT INTO sessions VALUES (?)', due);
    },
  },
  schedule: {
    next: deadline,
    run({ sql, now }) {
      sql.exec('DELETE FROM sessions WHERE expires_at <= ?', now);
    },
  },
});

it('shares the application alarm with a library across eviction', async () => {
  const name = crypto.randomUUID();
  const stub = workers.ChannelsTestObject.getByName(name);
  const due = Date.now() + 60_000;

  await runInDurableObject(stub, async (_instance, state) => {
    const scheduler = new DurabilityScheduler({ context: state });
    const sessions = new Sessions({ scheduler });
    sessions.create(due);
    expect(await state.storage.getAlarm()).toBe(due);
  });

  await evictDurableObject(stub);
  const recovered = workers.ChannelsTestObject.getByName(name);

  await runInDurableObject(recovered, async (_instance, state) => {
    const scheduler = new DurabilityScheduler({ context: state });
    const sessions = new Sessions({ scheduler });
    expect(sessions.deadline()).toBe(due);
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
