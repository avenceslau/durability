import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Durability, DurabilityAlarms, DurabilityScheduler } from '../index.js';
import { DurabilityOutbox } from '../outbox/index.js';
import { isJsonObject, isNumber, isString } from '../predicates.js';
import type { Json } from '../serialization.js';
import { DurabilitySocket, event } from '../socket/index.js';
import { contextFor, FakeStorage, socketContextFor } from '../test-fakes.js';
import { DurabilityShard, type ShardPartitionContext } from './index.js';

beforeEach(() => {
  vi.stubGlobal(
    'WebSocketRequestResponsePair',
    class {
      constructor(
        readonly request: string,
        readonly response: string
      ) {}
    }
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const cloneTables = [
  'items',
  'durability_migrations',
  'durability_shard_meta',
  'durability_calls',
  'durability_memos',
  'durability_alarms',
  'durability_outbox',
  'durability_outbox_seq',
  'durability_socket_events',
] as const;

const createItemTable = (storage: FakeStorage): void => {
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS items (
      id TEXT PRIMARY KEY,
      expires_at INTEGER
    );
  `);
};

/** Copies every table row verbatim to simulate a DO SQLite snapshot clone. */
const cloneStorage = (source: FakeStorage): FakeStorage => {
  const target = new FakeStorage();

  const schemaRows = source.sql
    .exec(
      `SELECT sql FROM sqlite_master
       WHERE type IN ('table', 'index')
         AND name NOT LIKE 'sqlite_%'
         AND sql IS NOT NULL`
    )
    .toArray();

  for (const row of schemaRows) {
    const ddl = row['sql'];

    if (isString(ddl)) {
      target.sql.exec(ddl);
    }
  }

  for (const table of cloneTables) {
    const exists =
      source.sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
          table
        )
        .toArray().length > 0;

    if (!exists) {
      continue;
    }

    const rows = source.sql.exec(`SELECT * FROM ${table}`).toArray();

    target.sql.exec(`DELETE FROM ${table}`);

    if (rows.length === 0) {
      continue;
    }

    const columns = Object.keys(rows[0]!);
    const placeholders = columns.map(() => '?').join(', ');

    for (const row of rows) {
      target.sql.exec(
        `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`,
        ...columns.map((column) => row[column] ?? null)
      );
    }
  }

  target.alarmAt = source.alarmAt;

  return target;
};

const itemIdOf = (payload: Json | undefined): string => {
  if (isJsonObject(payload)) {
    const itemId = payload['itemId'];

    return isString(itemId) ? itemId : '';
  }

  return '';
};

const createShardNode = (
  selfId: string,
  storage: FakeStorage,
  opts?: {
    readonly onSyncItem?: (itemId: string) => void;
    readonly onReapTtl?: () => void;
    readonly asymmetricLeftBug?: boolean;
    readonly deferSync?: boolean;
  }
) => {
  createItemTable(storage);

  const ctx = socketContextFor(storage);
  const scheduler = new DurabilityScheduler({ context: ctx });

  const jobs = new Durability({
    scheduler,
    retries: { maxAttempts: 5, delay: () => 60_000 },
    handlers: {
      syncItem: async ({
        payload,
        memoize,
      }: {
        payload: { itemId: string };
        memoize: <T>(key: string, fn: () => T | Promise<T>) => Promise<T>;
      }) => {
        opts?.onSyncItem?.(payload.itemId);

        await memoize('step1', () => payload.itemId);

        if (opts?.deferSync === true) {
          throw new Error('retry later');
        }

        return 'ok';
      },
      split: async () => {
        if (opts?.deferSync === true) {
          throw new Error('retry later');
        }

        return 'done';
      },
    },
  });

  const customJobs = new Durability({
    scheduler,
    channel: 'custom',
    retries: { maxAttempts: 5, delay: () => 60_000 },
    handlers: {
      syncItem: async ({
        payload,
        memoize,
      }: {
        payload: { itemId: string };
        memoize: <T>(key: string, fn: () => T | Promise<T>) => Promise<T>;
      }) => {
        opts?.onSyncItem?.(payload.itemId);

        await memoize('step1', () => payload.itemId);

        if (opts?.deferSync === true) {
          throw new Error('retry later');
        }

        return 'ok';
      },
    },
  });

  const alarms = new DurabilityAlarms({
    scheduler,
    handlers: {
      reapTtl: async () => {
        opts?.onReapTtl?.();
      },
      heartbeat: async () => undefined,
    },
  });

  const outbox = new DurabilityOutbox<{ itemId: string }>({
    scheduler,
    publish: async () => undefined,
  });

  const socket = new DurabilitySocket({
    context: ctx,
    inbound: {},
    outbound: {
      put: event<{ itemId: string }>(),
    },
  });

  const shard = new DurabilityShard<string>({
    scheduler,
    selfId,
    pruneUserData: ({ side, splitPoint, sql }) => {
      if (side === 'left') {
        sql.exec('DELETE FROM items WHERE id >= ?', splitPoint);
      } else {
        sql.exec('DELETE FROM items WHERE id < ?', splitPoint);
      }
    },
    partition: {
      calls: (
        call,
        { side, phase, splitPoint, sql }: ShardPartitionContext<string>
      ) => {
        if (call.operation === 'split') {
          return 'left';
        }

        const itemId = itemIdOf(call.payload);

        if (opts?.asymmetricLeftBug === true && side === 'left') {
          // Deliberately buggy inclusive boundary on L; claimedByRight must prevent split-brain.
          return itemId <= splitPoint ? 'left' : 'right';
        }

        if (phase === 'settle') {
          const present =
            sql.exec('SELECT 1 FROM items WHERE id = ?', itemId).toArray()
              .length > 0;

          if (present) {
            return side;
          }
        }

        return itemId >= splitPoint ? 'right' : 'left';
      },
      alarms: (alarm, { side }) => {
        if (alarm.name === 'reapTtl') {
          return { action: 'keep' };
        }

        return side === 'left' ? { action: 'keep' } : { action: 'drop' };
      },
      outbox: (entry, { splitPoint }) =>
        entry.entryKey >= splitPoint ? 'right' : 'left',
      socketEvents: (ev, { splitPoint }) =>
        itemIdOf(ev.payload) >= splitPoint ? 'right' : 'left',
    },
    reconcileAlarms: ({ sql }) => {
      const row = sql
        .exec(
          'SELECT MIN(expires_at) AS next_at FROM items WHERE expires_at IS NOT NULL'
        )
        .one();

      const nextAt = row['next_at'];

      return [
        {
          name: 'reapTtl',
          at: isNumber(nextAt) ? nextAt : null,
        },
      ];
    },
  });

  return { scheduler, jobs, customJobs, alarms, outbox, socket, shard };
};

describe('DurabilityShard', () => {
  it('blocks early alarms on an unsettled SQLite snapshot clone through both scheduler.alarm() and shard.alarm()', async () => {
    const leftStorage = new FakeStorage();
    const left = createShardNode('do-L', leftStorage, { deferSync: true });

    leftStorage.sql.exec(
      "INSERT INTO items (id, expires_at) VALUES ('a', NULL), ('z', NULL)"
    );
    await left.jobs.split({ id: 'split-0', payload: undefined });

    await expect
      .poll(
        () =>
          leftStorage.sql
            .exec("SELECT attempt FROM durability_calls WHERE id = 'split-0'")
            .one()['attempt']
      )
      .toBe(1);
    leftStorage.sql.exec(
      "UPDATE durability_calls SET next_attempt_at = 0 WHERE id = 'split-0'"
    );
    leftStorage.alarmAt = 0;

    left.shard.beginSplit('split-1');

    // Verbatim clone onto R while L's physical alarm is still armed.
    const rightStorage = cloneStorage(leftStorage);
    const executedOnRight: string[] = [];

    const right = createShardNode('do-R', rightStorage, {
      onSyncItem: (id) => executedOnRight.push(id),
    });

    expect(right.shard.isUnsettledClone()).toBe(true);

    // Both scheduler.alarm() and shard.alarm() fence unsettled clones and clear the physical alarm.
    await right.scheduler.alarm();

    expect(rightStorage.alarmAt).toBeNull();
    expect(
      rightStorage.sql.exec('SELECT status FROM durability_calls').toArray()
    ).toEqual([{ status: 'pending' }]);

    rightStorage.alarmAt = 0;
    expect(await right.shard.alarm()).toBe(false);
    expect(rightStorage.alarmAt).toBeNull();
    expect(executedOnRight).toEqual([]);

    // After settleRight(), ownership flips to do-R and alarms run normally.
    const settled = await right.shard.settleRight({
      splitId: 'split-1',
      splitPoint: 'm',
    });

    expect(settled.settled).toBe(true);
    expect(right.shard.isUnsettledClone()).toBe(false);
    expect(await right.shard.alarm()).toBe(true);
  });

  it('partitions calls, cascading memos, alarms, outbox, and socket events across snapshot-clone splits', async () => {
    const now = Date.now();
    const leftTtl = now + 60_000;
    const rightTtlEarly = now + 120_000;
    const rightTtlLate = now + 180_000;

    const leftStorage = new FakeStorage();
    const left = createShardNode('do-L', leftStorage, { deferSync: true });

    leftStorage.sql.exec(
      `INSERT INTO items (id, expires_at) VALUES
        ('a', ${leftTtl}),
        ('b', NULL),
        ('m', ${rightTtlLate}),
        ('z', ${rightTtlEarly});`
    );

    await left.jobs.syncItem({ id: 'job-a', payload: { itemId: 'a' } });
    await left.customJobs.syncItem({ id: 'job-z', payload: { itemId: 'z' } });
    await left.jobs.split({ id: 'split-0', payload: undefined });

    await expect
      .poll(() =>
        leftStorage.sql
          .exec('SELECT key FROM durability_memos ORDER BY key')
          .toArray()
      )
      .toEqual([{ key: 'job-a' }, { key: 'job-z' }]);

    await left.alarms.reapTtl(leftTtl);
    await left.alarms.heartbeat(now + 240_000);

    await left.outbox.stage('a', { itemId: 'a' });
    await left.outbox.stage('z', { itemId: 'z' });
    leftStorage.sql.exec(
      'UPDATE durability_outbox_seq SET next_version = 10 WHERE id = 1'
    );

    left.socket.put({ itemId: 'a' });
    left.socket.put({ itemId: 'z' });

    left.shard.beginSplit('split-m');
    const rightStorage = cloneStorage(leftStorage);
    const right = createShardNode('do-R', rightStorage);

    const settled = await right.shard.settleRight({
      splitId: 'split-m',
      splitPoint: 'm',
    });

    expect(settled.settled).toBe(true);
    expect(settled.alreadySettled).toBe(false);
    expect(settled.claimedByRight.callKeys).toEqual([
      { channel: 'custom', id: 'job-z' },
    ]);
    expect(settled.claimedByRight.outboxIds.length).toBe(1);

    // Retry settleRight is idempotent.
    const retry = await right.shard.settleRight({
      splitId: 'split-m',
      splitPoint: 'm',
    });

    expect(retry.alreadySettled).toBe(true);
    expect(retry.claimedByRight.callKeys).toEqual([
      { channel: 'custom', id: 'job-z' },
    ]);

    const committed = await left.shard.commitLeft({
      splitId: 'split-m',
      splitPoint: 'm',
      claimedByRight: settled.claimedByRight,
    });

    expect(committed.committed).toBe(true);

    expect(
      leftStorage.sql
        .exec('SELECT id FROM durability_calls ORDER BY id')
        .toArray()
    ).toEqual([{ id: 'job-a' }, { id: 'split-0' }]);
    expect(
      rightStorage.sql
        .exec('SELECT id FROM durability_calls ORDER BY id')
        .toArray()
    ).toEqual([{ id: 'job-z' }]);

    expect(
      leftStorage.sql
        .exec('SELECT key FROM durability_memos ORDER BY key')
        .toArray()
    ).toEqual([{ key: 'job-a' }]);
    expect(
      rightStorage.sql
        .exec('SELECT key FROM durability_memos ORDER BY key')
        .toArray()
    ).toEqual([{ key: 'job-z' }]);

    expect(
      leftStorage.sql
        .exec('SELECT name, scheduled_at FROM durability_alarms ORDER BY name')
        .toArray()
    ).toEqual([
      { name: 'heartbeat', scheduled_at: now + 240_000 },
      { name: 'reapTtl', scheduled_at: leftTtl },
    ]);
    expect(
      rightStorage.sql
        .exec('SELECT name, scheduled_at FROM durability_alarms ORDER BY name')
        .toArray()
    ).toEqual([{ name: 'reapTtl', scheduled_at: rightTtlEarly }]);

    expect(
      leftStorage.sql.exec('SELECT entry_key FROM durability_outbox').toArray()
    ).toEqual([{ entry_key: 'a' }]);
    expect(
      rightStorage.sql.exec('SELECT entry_key FROM durability_outbox').toArray()
    ).toEqual([{ entry_key: 'z' }]);
    expect(
      rightStorage.sql
        .exec('SELECT next_version FROM durability_outbox_seq WHERE id = 1')
        .one()
    ).toEqual({ next_version: 10 });

    expect(
      leftStorage.sql.exec('SELECT seq FROM durability_socket_events').toArray()
    ).toEqual([{ seq: 1 }]);
    expect(
      rightStorage.sql
        .exec('SELECT seq FROM durability_socket_events')
        .toArray()
    ).toEqual([{ seq: 2 }]);
  });

  it('prevents split-brain ownership via claimedByRight even when Left has an asymmetric boundary closure', async () => {
    const leftStorage = new FakeStorage();

    const left = createShardNode('do-L', leftStorage, {
      asymmetricLeftBug: true,
      deferSync: true,
    });

    leftStorage.sql.exec(
      "INSERT INTO items (id, expires_at) VALUES ('a', NULL), ('m', NULL)"
    );
    await left.jobs.syncItem({ id: 'job-boundary', payload: { itemId: 'm' } });

    await expect
      .poll(() =>
        leftStorage.sql.exec('SELECT key FROM durability_memos').toArray()
      )
      .toEqual([{ key: 'job-boundary' }]);

    left.shard.beginSplit('split-boundary');

    const rightStorage = cloneStorage(leftStorage);
    const right = createShardNode('do-R', rightStorage);

    const settled = await right.shard.settleRight({
      splitId: 'split-boundary',
      splitPoint: 'm',
    });

    expect(settled.claimedByRight.callKeys).toEqual([
      { channel: 'default', id: 'job-boundary' },
    ]);

    await left.shard.commitLeft({
      splitId: 'split-boundary',
      splitPoint: 'm',
      claimedByRight: settled.claimedByRight,
    });

    expect(
      rightStorage.sql.exec('SELECT id FROM durability_calls').toArray()
    ).toEqual([{ id: 'job-boundary' }]);
    expect(
      leftStorage.sql.exec('SELECT id FROM durability_calls').toArray()
    ).toEqual([]);
    expect(
      leftStorage.sql.exec('SELECT key FROM durability_memos').toArray()
    ).toEqual([]);
  });

  it('cancels stale reapTtl and physical alarm on Left when all TTL rows move to Right', async () => {
    const deadline = Date.now() + 90_000;
    const leftStorage = new FakeStorage();
    const left = createShardNode('do-L', leftStorage);

    leftStorage.sql.exec(
      `INSERT INTO items (id, expires_at) VALUES ('a', NULL), ('z', ${deadline})`
    );
    await left.alarms.reapTtl(deadline);
    expect(leftStorage.alarmAt).toBe(deadline);

    left.shard.beginSplit('split-ttl-move');
    const rightStorage = cloneStorage(leftStorage);
    const right = createShardNode('do-R', rightStorage);

    const settled = await right.shard.settleRight({
      splitId: 'split-ttl-move',
      splitPoint: 'm',
    });

    expect(settled.nextAlarmAt).toBe(deadline);
    expect(rightStorage.alarmAt).toBe(deadline);

    const committed = await left.shard.commitLeft({
      splitId: 'split-ttl-move',
      splitPoint: 'm',
      claimedByRight: settled.claimedByRight,
    });

    expect(committed.nextAlarmAt).toBeNull();
    expect(leftStorage.alarmAt).toBeNull();
    expect(
      leftStorage.sql.exec('SELECT name FROM durability_alarms').toArray()
    ).toEqual([]);
  });

  it('supports logical-copy splits (exportRightSlice -> importRightSlice -> commitLeft) and abortSplit', async () => {
    const now = Date.now();
    const leftTtl = now + 60_000;
    const rightTtl = now + 120_000;

    const leftStorage = new FakeStorage();
    const left = createShardNode('do-L', leftStorage, { deferSync: true });

    leftStorage.sql.exec(
      `INSERT INTO items (id, expires_at) VALUES ('a', ${leftTtl}), ('z', ${rightTtl})`
    );
    await left.jobs.syncItem({ id: 'job-a', payload: { itemId: 'a' } });
    await left.jobs.syncItem({ id: 'job-z', payload: { itemId: 'z' } });

    await expect
      .poll(() =>
        leftStorage.sql
          .exec('SELECT key FROM durability_memos ORDER BY key')
          .toArray()
      )
      .toEqual([{ key: 'job-a' }, { key: 'job-z' }]);

    await left.outbox.stage('z', { itemId: 'z' });
    leftStorage.sql.exec(
      'UPDATE durability_outbox_seq SET next_version = 12 WHERE id = 1'
    );

    // Abort an attempted split cleanly first.
    left.shard.beginSplit('split-aborted');
    expect(left.shard.meta().status).toBe('splitting');
    left.shard.abortSplit('split-aborted');
    expect(left.shard.meta()).toEqual({
      ownerDoId: 'do-L',
      status: 'active',
      splitId: null,
      settledSplitId: null,
    });

    // Execute logical-copy split.
    left.shard.beginSplit('split-logical');

    const slice = left.shard.exportRightSlice({
      splitId: 'split-logical',
      splitPoint: 'm',
    });

    expect(slice.calls.map((c) => c.id)).toEqual(['job-z']);
    expect(slice.memos.map((m) => m.key)).toEqual(['job-z']);
    expect(slice.outbox.map((o) => o.entryKey)).toEqual(['z']);
    expect(slice.outboxNextVersion).toBe(12);

    const rightStorage = new FakeStorage();
    const right = createShardNode('do-R', rightStorage);

    rightStorage.sql.exec(
      `INSERT INTO items (id, expires_at) VALUES ('z', ${rightTtl})`
    );

    const imported = await right.shard.importRightSlice({
      splitId: 'split-logical',
      splitPoint: 'm',
      slice,
    });

    expect(imported.settled).toBe(true);
    expect(imported.claimedByRight.callKeys).toEqual([
      { channel: 'default', id: 'job-z' },
    ]);
    expect(
      rightStorage.sql
        .exec('SELECT name, scheduled_at FROM durability_alarms')
        .toArray()
    ).toEqual([{ name: 'reapTtl', scheduled_at: rightTtl }]);
    expect(
      rightStorage.sql
        .exec('SELECT next_version FROM durability_outbox_seq WHERE id = 1')
        .one()
    ).toEqual({ next_version: 12 });

    await left.shard.commitLeft({
      splitId: 'split-logical',
      splitPoint: 'm',
      claimedByRight: imported.claimedByRight,
    });

    expect(
      leftStorage.sql.exec('SELECT id FROM durability_calls').toArray()
    ).toEqual([{ id: 'job-a' }]);
    expect(
      leftStorage.sql.exec('SELECT key FROM durability_memos').toArray()
    ).toEqual([{ key: 'job-a' }]);
    expect(
      leftStorage.sql.exec('SELECT id FROM durability_outbox').toArray()
    ).toEqual([]);
  });

  it('migrates forward and rolls back cleanly via DurabilityShard.migrate()', () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);

    expect(DurabilityShard.migrate(context)).toEqual({
      applied: ['durability_0027_create_shard_meta'],
      rolledBack: [],
    });

    expect(DurabilityShard.migrate(context, null)).toEqual({
      applied: [],
      rolledBack: ['durability_0027_create_shard_meta'],
    });

    expect(
      storage.sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'durability_shard_meta'"
        )
        .toArray()
    ).toEqual([]);
  });
});
