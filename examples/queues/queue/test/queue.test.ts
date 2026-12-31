import { evictDurableObject, runInDurableObject, SELF } from 'cloudflare:test';
import { env, exports as workerExports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type { QueueAdmin, QueueBinding } from '../src/index';
import { partitionFor, partitionName } from '../src/layout';
import type {
  Overview,
  PartitionConfig,
  PullBatch,
  RedriveStatus,
} from '../src/model';
import { orchestrators } from '../src/namespaces';
import type { Partition } from '../src/partition';
import type {
  Behaviour,
  Received,
  ScriptedConsumer,
  SinkStore,
} from './worker';

const stores = (workerExports as Record<string, unknown>)[
  'SinkStore'
] as DurableObjectNamespace<SinkStore>;
const partitions = (workerExports as Record<string, unknown>)[
  'Partition'
] as DurableObjectNamespace<Partition>;
/** The service bindings other Workers would declare; see `wrangler.test.jsonc`. */
const {
  QUEUE: queueBinding,
  ADMIN: queueAdmin,
  SCRIPTED: scripted,
} = env as unknown as {
  QUEUE: Service<QueueBinding>;
  ADMIN: Service<QueueAdmin>;
  SCRIPTED: Service<ScriptedConsumer>;
};

const admin = (path: string, method = 'GET', body?: unknown) =>
  SELF.fetch(`https://queue.test/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const expectOk = async (response: Response): Promise<Response> => {
  if (!response.ok) {
    throw new Error(`${response.status}: ${await response.text()}`);
  }
  return response;
};

const createQueue = async (settings: object = {}): Promise<string> => {
  const name = `q-${crypto.randomUUID()}`;
  await expectOk(await admin('/queues', 'POST', { name, settings }));
  return name;
};

const addTarget = async (
  queue: string,
  target: string,
  settings: object = {},
  behaviour: Behaviour = {}
) => {
  await stores.getByName(queue).behave(target, behaviour);
  await expectOk(
    await admin(`/queues/${queue}/targets/${target}`, 'PUT', {
      destination: { type: 'service', binding: 'SINK' },
      ...settings,
    })
  );
};

const sendOverHttp = (queue: string, body: unknown) =>
  SELF.fetch(`https://queue.test/queues/${queue}/messages`, {
    method: 'POST',
    headers: { Authorization: 'Bearer producer' },
    body: JSON.stringify(body),
  });

/**
 * Sends as a producer would: a partition that is behind answers 429, which
 * stored nothing, and the send is made again.
 */
const sendKey = async (
  queue: string,
  key: string,
  messages: { body: number; id?: string }[],
  remaining = 40
): Promise<Response> => {
  const response = await sendOverHttp(queue, { key, messages });
  if (response.status !== 429 || remaining === 0) {
    return response;
  }
  await response.body?.cancel();
  await scheduler.wait(250);
  return sendKey(queue, key, messages, remaining - 1);
};

/**
 * A send has one key, and the tests list messages of several keys together:
 * this makes one send per key, in the order the keys first appear. Resolves
 * to the first answer that is not a 202, or to the last one.
 */
const produce = async (
  queue: string,
  messages: { key: string; body: number; id?: string }[]
): Promise<Response> => {
  const keys = [...new Set(messages.map((message) => message.key))];
  let response: Response | undefined;
  for (const key of keys) {
    // eslint-disable-next-line no-await-in-loop
    await response?.body?.cancel();
    // eslint-disable-next-line no-await-in-loop
    response = await sendKey(
      queue,
      key,
      messages
        .filter((message) => message.key === key)
        .map(({ body, id }) => ({ body, ...(id === undefined ? {} : { id }) }))
    );
    if (response.status !== 202) {
      break;
    }
  }
  return response!;
};

const resume = async (queue: string, target: string) =>
  expectOk(
    await admin(`/queues/${queue}/targets/${target}/pause`, 'POST', {
      paused: false,
    })
  );

const overview = async (queue: string): Promise<Overview> =>
  (await expectOk(await admin(`/queues/${queue}`))).json();

const waitFor = async <T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  remaining = 400
): Promise<T> => {
  const value = await read();
  if (done(value)) {
    return value;
  }
  if (remaining === 0) {
    throw new Error(`Timed out; last value: ${JSON.stringify(value)}`);
  }
  await scheduler.wait(50);
  return waitFor(read, done, remaining - 1);
};

/** Pulls and acknowledges until the consumer has received `count` messages. */
const pullAll = async (
  queue: string,
  consumer: string,
  count: number,
  remaining = 300
): Promise<Record<string, number[]>> => {
  const byKey: Record<string, number[]> = {};
  let received = 0;
  for (let attempt = 0; received < count; attempt += 1) {
    if (attempt === remaining) {
      throw new Error(`Pulled only ${received} of ${count} messages`);
    }
    // eslint-disable-next-line no-await-in-loop
    const batch = await queueBinding.pull(queue, consumer);
    if (!batch) {
      // eslint-disable-next-line no-await-in-loop
      await scheduler.wait(100);
      continue;
    }
    for (const message of batch.messages) {
      (byKey[message.key] ??= []).push(message.body as number);
    }
    received += batch.messages.length;
    // eslint-disable-next-line no-await-in-loop
    expect(await queueBinding.ack(queue, consumer, batch.lease)).toBe(true);
  }
  return byKey;
};

const bodiesByKey = (deliveries: Received[]): Record<string, number[]> => {
  const byKey: Record<string, number[]> = {};
  for (const delivery of deliveries) {
    for (const [index, key] of delivery.keys.entries()) {
      (byKey[key] ??= []).push(delivery.bodies[index]!);
    }
  }
  return byKey;
};

const received = (queue: string, target: string, count: number) =>
  waitFor(
    () => stores.getByName(queue).deliveries(target),
    (deliveries) =>
      deliveries.reduce((all, entry) => all + entry.keys.length, 0) >= count
  );

describe('fifo queue', () => {
  it('delivers each key in order to every target', async () => {
    const queue = await createQueue({ partitions: { min: 4, max: 4 } });
    await addTarget(queue, 'first');
    await addTarget(queue, 'second', { maxBatchSize: 3 });

    const keys = ['a', 'b', 'c', 'd', 'e', 'f'];
    for (let round = 0; round < 5; round += 1) {
      // eslint-disable-next-line no-await-in-loop
      const response = await produce(
        queue,
        keys.map((key) => ({ key, body: round }))
      );
      expect(response.status).toBe(202);
    }

    for (const target of ['first', 'second']) {
      // eslint-disable-next-line no-await-in-loop
      const byKey = bodiesByKey(await received(queue, target, 30));
      for (const key of keys) {
        expect(byKey[key]).toEqual([0, 1, 2, 3, 4]);
      }
    }
  });

  it('retries a message before the next of its key, then dead-letters it', async () => {
    const queue = await createQueue();
    // Both deliveries of the first message fail and it is dead-lettered; the
    // third failure is the second message's first delivery.
    await addTarget(
      queue,
      'flaky',
      { maxBatchSize: 1, maxRetries: 1 },
      { failures: 3 }
    );

    await produce(queue, [
      { key: 'k', body: 1 },
      { key: 'k', body: 2 },
      { key: 'k', body: 3 },
    ]);

    const deliveries = await received(queue, 'flaky', 2);
    expect(deliveries.map((entry) => [entry.bodies, entry.attempts])).toEqual([
      [[2], [2]],
      [[3], [1]],
    ]);

    const deadLetters = await env.STORAGE.list({
      prefix: `dead-letters/${queue}/flaky/`,
    });
    expect(deadLetters.objects).toHaveLength(1);
    const state = await waitFor(
      () => overview(queue),
      (current) => current.partitions[0]?.targets['flaky']?.deadLettered === 1
    );
    expect(state.partitions[0]?.targets['flaky']?.retries).toBe(3);

    const started = await admin(
      `/queues/${queue}/targets/flaky/redrive`,
      'POST'
    );
    expect(started.status).toBe(202);
    const finished = await waitFor(
      async () =>
        (await admin(`/queues/${queue}/redrive`)).json<RedriveStatus>(),
      (status) => !status.running
    );
    expect(finished).toMatchObject({ target: 'flaky', redriven: 1, left: 0 });
    const afterRedrive = await received(queue, 'flaky', 3);
    expect(afterRedrive[2]?.bodies).toEqual([1]);
  });

  it('replays every dead letter of every target through the binding', async () => {
    const queue = await createQueue({ partitions: { min: 2, max: 2 } });
    // More dead letters than one listing page holds, across two targets.
    const count = 120;
    const failing = { maxBatchSize: 1, maxRetries: 0 };
    await addTarget(queue, 'first', failing, { failures: count });
    await addTarget(queue, 'second', failing, { failures: count });
    await addTarget(queue, 'healthy');

    await produce(
      queue,
      Array.from({ length: count }, (_, body) => ({ key: `key-${body}`, body }))
    );
    await received(queue, 'healthy', count);
    const deadLetters = (target: string) =>
      env.STORAGE.list({
        prefix: `dead-letters/${queue}/${target}/`,
        limit: 1000,
      });
    await waitFor(
      async () => [
        (await deadLetters('first')).objects.length,
        (await deadLetters('second')).objects.length,
      ],
      (counts) => counts.every((entries) => entries === count)
    );

    // The call starts a job on the Redriver object and returns at once.
    expect(await queueBinding.redrive(queue)).toMatchObject({ running: true });
    const finished = await waitFor(
      () => queueBinding.redriveStatus(queue),
      (status) => status?.running === false
    );
    expect(finished).toMatchObject({ redriven: 2 * count, left: 0 });
    expect(finished?.target).toBeUndefined();
    expect((await deadLetters('first')).objects).toEqual([]);
    expect((await deadLetters('second')).objects).toEqual([]);

    for (const target of ['first', 'second']) {
      // eslint-disable-next-line no-await-in-loop
      const byKey = bodiesByKey(await received(queue, target, count));
      expect(Object.keys(byKey)).toHaveLength(count);
    }
    // Redriven messages are marked for the target that failed them.
    expect(
      (await stores.getByName(queue).deliveries('healthy')).reduce(
        (all, entry) => all + entry.keys.length,
        0
      )
    ).toBe(count);
  });

  it('lets several pull consumers read every key in order', async () => {
    const queue = await createQueue({
      partitions: { min: 3, max: 3 },
      pullConsumers: true,
    });
    expect((await overview(queue)).targets['pull']?.destination).toEqual({
      type: 'pull',
    });
    const reserved = await admin(`/queues/${queue}/targets/pull`, 'PUT', {
      destination: { type: 'archive' },
    });
    expect(reserved.status).toBe(409);

    const keys = ['a', 'b', 'c', 'd', 'e', 'f'];
    for (let round = 0; round < 5; round += 1) {
      // eslint-disable-next-line no-await-in-loop
      await produce(
        queue,
        keys.map((key) => ({ key, body: round }))
      );
    }

    for (const consumer of ['billing', 'search']) {
      // eslint-disable-next-line no-await-in-loop
      const byKey = await pullAll(queue, consumer, 30);
      for (const key of keys) {
        expect(byKey[key]).toEqual([0, 1, 2, 3, 4]);
      }
      // eslint-disable-next-line no-await-in-loop
      expect(await queueBinding.pull(queue, consumer)).toBeUndefined();
    }
  });

  it('hands unacknowledged messages out again, over HTTP too', async () => {
    const queue = await createQueue({ pullConsumers: true });
    await produce(queue, [
      { key: 'k', body: 1 },
      { key: 'k', body: 2 },
    ]);

    const first = await waitFor(
      () => queueBinding.pull(queue, 'slow', { visibilityMs: 300 }),
      (batch) => batch !== undefined
    );
    expect(first?.attempt).toBe(1);
    // The lease is still running, and one partition hands out one range at a time.
    expect(await queueBinding.pull(queue, 'slow')).toBeUndefined();

    const request = (action: string, body: object, token = 'consumer') =>
      SELF.fetch(
        `https://queue.test/queues/${queue}/consumers/slow/${action}`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        }
      );
    expect((await request('pull', {}, 'producer')).status).toBe(401);
    const second = await waitFor(
      async () => (await request('pull', {})).json<PullBatch | null>(),
      (batch) => batch !== null
    );
    expect(second?.attempt).toBe(2);
    expect(second?.messages.map((message) => message.body)).toEqual(
      first?.messages.map((message) => message.body)
    );

    const stale = await request('ack', { lease: first!.lease });
    expect(stale.status).toBe(409);
    const current = await request('ack', { lease: second!.lease });
    expect(await current.json()).toEqual({ settled: true });
  });

  it('removes batches from the pull bucket when their retention ends', async () => {
    const queue = await createQueue({ pullConsumers: true });
    await produce(queue, [
      { key: 'a', body: 1 },
      { key: 'b', body: 2 },
    ]);
    const stored = () => env.PULL.list({ prefix: `${queue}/` });
    await waitFor(stored, (page) => page.objects.length > 0);

    // Retention is counted in days, so the test shortens it to a millisecond
    // in the partition's stored config and runs the sweep itself.
    const { epochs } = await overview(queue);
    const partition = partitions.getByName(`${queue}/${epochs[0]!.epoch}/0`);
    await runInDurableObject(partition, async (instance, state) => {
      const config = state.storage.kv.get<PartitionConfig>('config')!;
      state.storage.kv.put('config', { ...config, pullRetentionMs: 1 });
      await scheduler.wait(5);
      await (
        instance as unknown as { enforceRetention(): Promise<void> }
      ).enforceRetention();
      expect(
        state.storage.sql.exec('SELECT object_key FROM pull_batches').toArray()
      ).toEqual([]);
    });
    expect((await stored()).objects).toEqual([]);
  });

  it('keeps pulled keys in order across a resize', async () => {
    const queue = await createQueue({
      partitions: { min: 2, max: 8 },
      pullConsumers: true,
    });
    const keys = Array.from({ length: 8 }, (_, index) => `key-${index}`);
    const sendRound = (body: number) =>
      produce(
        queue,
        keys.map((key) => ({ key, body }))
      );

    for (let body = 0; body < 5; body += 1) {
      // eslint-disable-next-line no-await-in-loop
      await sendRound(body);
    }
    await expectOk(
      await admin(`/queues/${queue}/resize`, 'POST', { partitions: 5 })
    );
    for (let body = 5; body < 10; body += 1) {
      // eslint-disable-next-line no-await-in-loop
      await sendRound(body);
    }

    const byKey = await pullAll(queue, 'reader', keys.length * 10);
    for (const key of keys) {
      expect(byKey[key]).toEqual(Array.from({ length: 10 }, (_, n) => n));
    }
  });

  it('dead-letters what a queue without targets accepts, for a later redrive', async () => {
    const queue = await createQueue();
    await produce(queue, [
      { key: 'a', body: 1 },
      { key: 'a', body: 2 },
      { key: 'b', body: 3 },
    ]);

    const point = await waitFor(
      async () => {
        const { points } = await overview(queue);
        return points[points.length - 1];
      },
      (latest) => latest?.withoutTarget === 3
    );
    expect(point?.accepted).toBe(3);
    const stored = await env.STORAGE.list({
      prefix: `dead-letters/${queue}/_no-target/`,
    });
    expect(stored.objects.length).toBeGreaterThan(0);

    // A target added later was not there for those messages; a redrive
    // delivers them to it.
    await addTarget(queue, 'late');
    await queueBinding.redrive(queue);
    const byKey = bodiesByKey(await received(queue, 'late', 3));
    expect(byKey).toEqual({ a: [1, 2], b: [3] });
    await produce(queue, [{ key: 'a', body: 4 }]);
    expect(bodiesByKey(await received(queue, 'late', 4))['a']).toEqual([
      1, 2, 4,
    ]);
  });

  it('takes one key per send and stores it in one partition', async () => {
    const queue = await createQueue({ partitions: { min: 4, max: 4 } });
    await addTarget(queue, 'orders');

    const response = await sendOverHttp(queue, {
      key: 'k',
      messages: [{ body: 1, id: 'first' }, { body: 2 }, { body: 3 }],
    });
    expect(response.status).toBe(202);
    const outcome = await response.json<{ accepted: boolean; ids: string[] }>();
    expect(outcome.accepted).toBe(true);
    expect(outcome.ids).toHaveLength(3);
    expect(outcome.ids[0]).toBe('first');

    const state = await waitFor(
      () => overview(queue),
      (current) => current.partitions.some((entry) => entry.accepted === 3)
    );
    expect(state.partitions.filter((entry) => entry.accepted > 0)).toHaveLength(
      1
    );
    expect(bodiesByKey(await received(queue, 'orders', 3))).toEqual({
      k: [1, 2, 3],
    });

    // Messages of several keys are not one send.
    const mixed = await sendOverHttp(queue, [
      { key: 'a', body: 1 },
      { key: 'b', body: 2 },
    ]);
    expect(mixed.status).toBe(400);
  });

  it('holds back only the key of a retried message', async () => {
    const queue = await createQueue();
    await stores.getByName(queue).behave('orders', { retryOnce: [1] });
    await expectOk(
      await admin(`/queues/${queue}/targets/orders`, 'PUT', {
        destination: { type: 'rpc', binding: 'RPC_SINK' },
        retryDelaySeconds: 1,
        // Until both keys are stored, so that they share the batch.
        paused: true,
      })
    );

    // `a` and `b` share the batch. The consumer retries a:1, so a:2 waits
    // behind it while both of b's messages are done at once.
    await produce(queue, [
      { key: 'a', body: 1 },
      { key: 'a', body: 2 },
      { key: 'b', body: 3 },
      { key: 'b', body: 4 },
    ]);
    await resume(queue, 'orders');
    const deliveries = await received(queue, 'orders', 4);
    expect(
      deliveries.map((entry) => [entry.keys, entry.bodies, entry.attempts])
    ).toEqual([
      [
        ['b', 'b'],
        [3, 4],
        [1, 1],
      ],
      // The first delivery of a:2 did not count against it.
      [
        ['a', 'a'],
        [1, 2],
        [2, 1],
      ],
    ]);
    // A partition reports at most once a second, so the count follows.
    const counted = await waitFor(
      async () => (await overview(queue)).partitions[0]?.targets['orders'],
      (target) => target?.retries === 1
    );
    expect(counted).toMatchObject({ retries: 1, deadLettered: 0 });
  });

  it('holds a new page behind a retry only for the blocked key', async () => {
    const queue = await createQueue();
    await addTarget(
      queue,
      'orders',
      { paused: true, maxBatchSize: 2, retryDelaySeconds: 1 },
      { retryOnce: [2] }
    );
    await produce(queue, [
      { key: 'a', body: 1 },
      { key: 'a', body: 2 },
      { key: 'a', body: 3 },
      { key: 'b', body: 4 },
    ]);
    await resume(queue, 'orders');

    const deliveries = await received(queue, 'orders', 4);
    expect(deliveries.map((entry) => [entry.bodies, entry.attempts])).toEqual([
      [[1], [1]],
      [[4], [1]],
      [
        [2, 3],
        [2, 1],
      ],
    ]);
  });

  it('lets a POSTed target retry single messages in its answer', async () => {
    const queue = await createQueue();
    // Paused until all three are stored, so that they share the batch.
    await addTarget(queue, 'hook', { paused: true }, { retryOnce: [2] });

    await produce(queue, [
      { key: 'a', body: 1 },
      { key: 'b', body: 2 },
      { key: 'c', body: 3 },
    ]);
    await resume(queue, 'hook');
    const deliveries = await received(queue, 'hook', 3);
    expect(deliveries.map((entry) => [entry.bodies, entry.attempts])).toEqual([
      [
        [1, 3],
        [1, 1],
      ],
      [[2], [2]],
    ]);
  });

  /** The partition that accepted `count` messages, and its Durable Object. */
  const partitionWith = async (queue: string, count: number) => {
    const { partitions: samples } = await waitFor(
      () => overview(queue),
      (current) => current.partitions.some((entry) => entry.accepted === count)
    );
    const { epoch, index } = samples.find((entry) => entry.accepted === count)!;
    return partitions.getByName(`${queue}/${epoch}/${index}`);
  };

  const waitingFor = (partition: DurableObjectStub<Partition>) =>
    runInDurableObject(partition, (_instance, state) =>
      state.storage.sql
        .exec<{ target: string; retry_at: number }>(
          'SELECT target, retry_at FROM pending'
        )
        .toArray()
    );

  it("caps the delay a consumer asks for, and gives up a removed target's retries", async () => {
    const queue = await createQueue();
    // As JSON this is a number; in milliseconds it is no longer finite.
    await addTarget(
      queue,
      'hook',
      {},
      { retryOnce: [1], retryDelaySeconds: 1e308 }
    );
    await produce(queue, [{ key: 'a', body: 1 }]);

    const partition = await partitionWith(queue, 1);
    const [waiting] = await waitFor(
      () => waitingFor(partition),
      (rows) => rows.length === 1 && rows[0]!.retry_at > Date.now()
    );
    expect(waiting!.retry_at).toBeLessThanOrEqual(Date.now() + 86_400_000);

    await expectOk(await admin(`/queues/${queue}/targets/hook`, 'DELETE'));
    await waitFor(
      () => waitingFor(partition),
      (rows) => rows.length === 0
    );
  });

  it('moves a target past messages retention removed before it received them', async () => {
    const queue = await createQueue();
    await addTarget(queue, 'held', { paused: true });
    await produce(queue, [
      { key: 'k', body: 1 },
      { key: 'k', body: 2 },
    ]);

    // Retention is counted in days, so the test makes the messages old and
    // runs the sweep itself.
    const partition = await partitionWith(queue, 2);
    await runInDurableObject(partition, async (instance, state) => {
      state.storage.sql.exec(
        'UPDATE durability_log_records SET appended_at = 0'
      );
      await (
        instance as unknown as { enforceRetention(): Promise<void> }
      ).enforceRetention();
    });
    await expectOk(
      await admin(`/queues/${queue}/targets/held/pause`, 'POST', {
        paused: false,
      })
    );

    // Nothing is left to deliver, and the target is not left behind it.
    const held = await waitFor(
      async () =>
        (await overview(queue)).partitions.find((entry) => entry.accepted === 2)
          ?.targets['held'],
      (target) => target?.settled === 2
    );
    expect(held?.lastError).toMatch(/Retention removed/);
    expect(await stores.getByName(queue).deliveries('held')).toEqual([]);
  });

  const messagesHeld = (state: DurableObjectState): number =>
    state.storage.sql
      .exec<{ count: number }>(
        'SELECT COUNT(*) AS count FROM durability_log_records'
      )
      .one().count;

  it('deletes messages once every target has acknowledged them', async () => {
    const queue = await createQueue({ partitions: { min: 1, max: 1 } });
    await addTarget(queue, 'running');
    await addTarget(queue, 'held', { paused: true });
    await produce(queue, [
      { key: 'k', body: 1 },
      { key: 'k', body: 2 },
      { key: 'k', body: 3 },
    ]);
    await received(queue, 'running', 3);
    const partition = await partitionWith(queue, 3);
    const settledBy = (target: string) =>
      waitFor(
        async () => (await overview(queue)).partitions[0]?.targets[target],
        (progress) => progress?.settled === 3
      );
    await settledBy('running');

    // A settled message is kept for a minute, so the test makes the messages
    // older than that and runs the sweep itself.
    const heldAfterSweep = () =>
      runInDurableObject(partition, async (instance, state) => {
        state.storage.sql.exec(
          'UPDATE durability_log_records SET appended_at = appended_at - 120000'
        );
        await (
          instance as unknown as { enforceRetention(): Promise<void> }
        ).enforceRetention();
        return messagesHeld(state);
      });

    // `held` has received none of them yet.
    expect(await heldAfterSweep()).toBe(3);

    await resume(queue, 'held');
    await settledBy('held');
    expect(await heldAfterSweep()).toBe(0);

    // What is sent next follows what was deleted.
    await produce(queue, [{ key: 'k', body: 4 }]);
    const byKey = bodiesByKey(await received(queue, 'held', 4));
    expect(byKey['k']).toEqual([1, 2, 3, 4]);
  });

  const gigabyte = 1024 ** 3;

  /**
   * A partition moves its oldest messages out once it holds more bytes than
   * it should. A few test messages are far from that, so this tells the log
   * it holds a gigabyte more for the length of one sweep.
   */
  const sweepAsIfFull = (partition: DurableObjectStub<Partition>) =>
    runInDurableObject(partition, async (instance, state) => {
      state.storage.sql.exec(
        'UPDATE durability_log_seq SET total_bytes = total_bytes + ?',
        gigabyte
      );
      await (
        instance as unknown as { enforceRetention(): Promise<void> }
      ).enforceRetention();
      state.storage.sql.exec(
        'UPDATE durability_log_seq SET total_bytes = MAX(0, total_bytes - ?)',
        gigabyte
      );
      return state.storage.sql
        .exec<{ count: number }>(
          'SELECT COUNT(*) AS count FROM durability_log_records'
        )
        .one().count;
    });

  const backlogInBucket = async (queue: string) =>
    (await env.STORAGE.list({ prefix: `backlog/${queue}/` })).objects.length;

  it('keeps a backlog that outgrows its partition in R2 and delivers it in order', async () => {
    const queue = await createQueue({ partitions: { min: 1, max: 1 } });
    await addTarget(queue, 'held', { paused: true });
    await addTarget(queue, 'running');
    const bodies = Array.from({ length: 30 }, (_, body) => body);
    await produce(
      queue,
      bodies.map((body) => ({ key: `k${body % 3}`, body }))
    );
    await received(queue, 'running', 30);

    // `held` has received none of them, so they are kept, in R2.
    const partition = await partitionWith(queue, 30);
    expect(await sweepAsIfFull(partition)).toBe(0);
    expect(await backlogInBucket(queue)).toBe(1);

    await expectOk(
      await admin(`/queues/${queue}/targets/held/pause`, 'POST', {
        paused: false,
      })
    );
    const byKey = bodiesByKey(await received(queue, 'held', 30));
    for (const key of ['k0', 'k1', 'k2']) {
      expect(byKey[key]).toEqual(
        bodies.filter((body) => `k${body % 3}` === key)
      );
    }

    // Every target has them now, so a sweep deletes them from R2.
    await waitFor(
      async () => {
        await sweepAsIfFull(partition);
        return backlogInBucket(queue);
      },
      (segments) => segments === 0
    );
  });

  it('drops what every target has received instead of keeping it', async () => {
    const queue = await createQueue({ partitions: { min: 1, max: 1 } });
    await addTarget(queue, 'running');
    await produce(
      queue,
      Array.from({ length: 10 }, (_, body) => ({ key: 'k', body }))
    );
    await received(queue, 'running', 10);
    const partition = await partitionWith(queue, 10);
    await waitFor(
      async () =>
        (await overview(queue)).partitions[0]?.targets['running']?.settled,
      (settled) => settled === 10
    );

    expect(await sweepAsIfFull(partition)).toBe(0);
    expect(await backlogInBucket(queue)).toBe(0);
    // The queue goes on as before.
    await produce(queue, [{ key: 'k', body: 10 }]);
    expect(bodiesByKey(await received(queue, 'running', 11))['k']).toHaveLength(
      11
    );
  });

  it('refuses to turn a consumer target into an archive', async () => {
    const queue = await createQueue();
    await addTarget(queue, 'orders');
    const response = await admin(`/queues/${queue}/targets/orders`, 'PUT', {
      destination: { type: 'archive' },
    });
    expect(response.status).toBe(409);
    await response.body?.cancel();
  });

  it('refuses a call that waited too long, without storing it', async () => {
    const queue = await createQueue({ partitions: { min: 1, max: 1 } });
    await addTarget(queue, 'orders');
    await produce(queue, [{ key: 'k', body: 1 }]);
    await received(queue, 'orders', 1);
    const partition = await partitionWith(queue, 1);
    const { epochs } = await overview(queue);

    // As the Worker would call it, ten seconds ago, having itself refused
    // five messages since its previous call.
    const late = await partition.append({
      inputs: [
        {
          identity: { queue, epoch: epochs[0]!.epoch, index: 0 },
          messages: [{ id: 'late', key: 'k', body: 2, sentAt: Date.now() }],
        },
      ],
      issuedAt: Date.now() - 10_000,
      refused: 5,
    });
    expect(late).toMatchObject({
      success: false,
      error: { name: 'Backpressure' },
    });

    // Nothing more was stored, and all six count as refused, which is what
    // the autoscaler reads as demand.
    const sample = await waitFor(
      async () => (await overview(queue)).partitions[0],
      (current) => current?.rejected === 6
    );
    expect(sample?.accepted).toBe(1);
    expect(await stores.getByName(queue).deliveries('orders')).toHaveLength(1);
  });

  it('gives a target what was sent after it was added, however late a partition hears', async () => {
    const queue = await createQueue({ partitions: { min: 1, max: 1 } });
    await addTarget(queue, 'first');
    await produce(queue, [
      { key: 'k', body: 1 },
      { key: 'k', body: 2 },
    ]);
    await received(queue, 'first', 2);
    await scheduler.wait(20);
    const addedAt = Date.now();
    await scheduler.wait(20);
    await produce(queue, [
      { key: 'k', body: 3 },
      { key: 'k', body: 4 },
    ]);
    await received(queue, 'first', 4);

    // The partition now hears of a target that was added between the two
    // sends: the config reaches it after messages 3 and 4 did.
    const partition = await partitionWith(queue, 4);
    const { epochs } = await overview(queue);
    await runInDurableObject(partition, async (instance, state) => {
      const config = state.storage.kv.get<PartitionConfig>('config')!;
      const version = state.storage.kv.get<number>('config:version')!;
      await instance.configure(
        { queue, epoch: epochs[0]!.epoch, index: 0 },
        {
          group: queue,
          channel: 'config',
          topologyVersion: 0,
          version: version + 1_000,
          value: {
            ...config,
            targets: {
              ...config.targets,
              late: { ...config.targets['first']!, addedAt },
            },
          },
        }
      );
    });

    const byKey = bodiesByKey(await received(queue, 'late', 2));
    expect(byKey['k']).toEqual([3, 4]);
  });

  it('creates a queue together with its targets', async () => {
    const queue = `q-${crypto.randomUUID()}`;
    await queueAdmin.create(
      queue,
      { partitions: { min: 2, max: 2 } },
      { orders: { destination: { type: 'service', binding: 'SINK' } } }
    );
    // Sent at once: no partition may take the queue for one without targets.
    await produce(
      queue,
      Array.from({ length: 8 }, (_, body) => ({ key: `k${body}`, body }))
    );
    await received(queue, 'orders', 8);
    const state = await overview(queue);
    expect(Object.keys(state.targets)).toEqual(['orders']);
    expect(state.partitions.map((entry) => entry.withoutTarget)).toEqual(
      state.partitions.map(() => 0)
    );

    const reserved = await admin('/queues', 'POST', {
      name: `q-${crypto.randomUUID()}`,
      targets: { pull: { destination: { type: 'archive' } } },
    });
    expect(reserved.status).toBe(409);
    await reserved.body?.cancel();
  });

  it('settles a batch the way Cloudflare Queues does', async () => {
    const delivery = (bodies: string[]) => ({
      queue: 'q',
      target: 't',
      partition: 'q/1/0',
      messages: bodies.map((body, index) => ({
        id: `m${index}`,
        key: 'k',
        offset: index,
        body,
        sentAt: 0,
        attempts: 1,
      })),
    });
    const settle = (bodies: string[]) =>
      scripted.deliverQueueBatch(delivery(bodies));

    // The first call on a message wins; returning acknowledges the rest.
    expect(
      await settle(['ack then retry', 'retry then ack', 'left alone'])
    ).toEqual({
      acked: ['m0', 'm2'],
      retried: [{ id: 'm1', delaySeconds: 5 }],
    });
    // A call on a message beats a call on the batch, and the first call on the batch wins.
    expect(await settle(['ack then retry', 'retry all', 'left alone'])).toEqual(
      {
        acked: ['m0'],
        retried: [
          { id: 'm1', delaySeconds: 9 },
          { id: 'm2', delaySeconds: 9 },
        ],
      }
    );
    // Throwing retries what was not acknowledged.
    expect(await settle(['ack then retry', 'throw'])).toEqual({
      acked: ['m0'],
      retried: [{ id: 'm1' }],
    });
    expect(await settle(['ack all', 'throw'])).toEqual({
      acked: ['m0', 'm1'],
      retried: [],
    });
  });

  it('has no partition limit of its own unless one is set', async () => {
    const queue = await createQueue();
    const resizeTo = (count: number) =>
      admin(`/queues/${queue}/resize`, 'POST', { partitions: count });
    const count = async () => (await overview(queue)).epochs.at(-1)?.count;

    await expectOk(await resizeTo(20));
    expect(await count()).toBe(20);

    // Setting a limit brings the queue back inside it.
    await expectOk(
      await admin(`/queues/${queue}`, 'PATCH', { partitions: { max: 4 } })
    );
    expect(await count()).toBe(4);
    expect((await resizeTo(5)).status).toBe(409);
  });

  it('configures queues over the admin binding', async () => {
    const queue = `q-${crypto.randomUUID()}`;
    await queueAdmin.create(queue, { partitions: { min: 2 } });
    await queueAdmin.putTarget(queue, 'orders', {
      destination: { type: 'rpc', binding: 'RPC_SINK' },
    });
    await queueAdmin.updateSettings(queue, { maxBacklog: 7 });

    const state = await queueAdmin.overview(queue);
    expect(state.settings).toMatchObject({
      // No `max`: the queue grows as far as it needs to.
      partitions: { min: 2, max: null },
      maxBacklog: 7,
    });
    expect(state.targets['orders']).toMatchObject({
      maxBatchSize: 10,
      maxRetries: 3,
    });
    expect((await queueAdmin.list()).map((entry) => entry.name)).toContain(
      queue
    );

    await queueBinding.send(queue, { key: 'k', messages: [{ body: 1 }] });
    expect(bodiesByKey(await received(queue, 'orders', 1))).toEqual({ k: [1] });

    await queueAdmin.delete(queue);
    expect((await queueAdmin.list()).map((entry) => entry.name)).not.toContain(
      queue
    );
  });

  it.each([[1, 2], [2, 1]])(
    'hands off unrelated keys across a %i to %i resize while a retry waits',
    async (from, to) => {
      const queue = await createQueue({
        partitions: { min: 1, max: 2 },
        maxConcurrency: 1,
      });

      const resize = (count: number) =>
        admin(`/queues/${queue}/resize`, 'POST', { partitions: count });

      if (from === 2) {
        await expectOk(await resize(from));
      }

      const layout = { epoch: from, count: 2 };
      const index = partitionFor(queue, layout, 'slow').index;

      const other = Array.from({ length: 64 }, (_, n) => `other-${n}`).find(
        (key) => partitionFor(queue, layout, key).index === index
      )!;

      const behavior = { retryOnce: [1], retryDelaySeconds: 6 };
      await addTarget(queue, 'orders', { perKeyHandoff: true, maxBatchSize: 1 }, behavior);
      await addTarget(queue, 'control', { maxBatchSize: 1 }, behavior);

      await expectOk(await produce(queue, [{ key: 'slow', body: 1 }]));
      await waitFor(
        () => overview(queue),
        (state) => state.partitions.some((sample) =>
          sample.targets.orders?.retries === 1 && sample.targets.control?.retries === 1
        )
      );
      await expectOk(await resize(to));
      await expectOk(await produce(queue, [
        { key: 'slow', body: 2 },
        { key: other, body: 3 },
      ]));

      const first = await received(queue, 'orders', 1);
      expect(first.map((entry) => entry.bodies)).toEqual([[3]]);
      expect(await stores.getByName(queue).deliveries('control')).toEqual([]);

      const control = await received(queue, 'control', 3);
      const orders = await received(queue, 'orders', 3);
      expect(orders.map((entry) => entry.bodies)).toEqual([[3], [1], [2]]);
      expect(orders.map((entry) => entry.attempts)).toEqual([[1], [2], [1]]);
      expect(control.map((entry) => entry.bodies)).toEqual([[1], [2], [3]]);
      expect(await stores.getByName(queue).mostRunningAtOnce()).toBe(1);
    }
  );

  it('releases one retried key before its peer drains, even after eviction', async () => {
    const queue = await createQueue({ partitions: { min: 1, max: 2 } });
    const sink = stores.getByName(queue);

    const retries = (count: number) => waitFor(
      () => overview(queue),
      (state) => state.partitions[0]?.targets.orders?.retries === count
    );

    await addTarget(
      queue,
      'orders',
      { perKeyHandoff: true },
      { retryOnce: [1], retryDelaySeconds: 12 }
    );
    await expectOk(await produce(queue, [{ key: 'slow', body: 1 }]));
    await retries(1);
    await sink.behave('orders', { retryOnce: [2], retryDelaySeconds: 4 });
    await expectOk(await produce(queue, [{ key: 'fast', body: 2 }]));
    await retries(2);
    await expectOk(await admin(`/queues/${queue}/resize`, 'POST', { partitions: 2 }));
    await expectOk(await produce(queue, [
      { key: 'slow', body: 4 },
      { key: 'fast', body: 3 },
      { key: 'unrelated', body: 5 },
    ]));

    const first = await received(queue, 'orders', 1);
    expect(first.flatMap((entry) => entry.bodies)).toEqual([5]);
    const successor = partitionFor(queue, { epoch: 2, count: 2 }, 'slow');
    await evictDurableObject(partitions.getByName(partitionName(successor)));

    const complete = await received(queue, 'orders', 5);
    expect(complete.flatMap((entry) => entry.bodies)).toEqual([5, 2, 3, 1, 4]);
    expect(complete.flatMap((entry) => entry.attempts)).toEqual([1, 2, 1, 2, 1]);
  });

  it('keeps every key in order across a resize', async () => {
    // Five at most, so the autoscaler cannot resize again behind the test.
    const queue = await createQueue({ partitions: { min: 2, max: 5 } });
    await addTarget(queue, 'slow', { maxBatchSize: 2 }, { delayMs: 20 });
    const keys = Array.from({ length: 12 }, (_, index) => `key-${index}`);
    const send = (from: number, to: number) =>
      Promise.all(
        keys.map(async (key) => {
          for (let body = from; body < to; body += 1) {
            // eslint-disable-next-line no-await-in-loop
            const response = await produce(queue, [{ key, body }]);
            expect(response.status).toBe(202);
          }
        })
      );

    await send(0, 5);
    const resizing = admin(`/queues/${queue}/resize`, 'POST', {
      partitions: 5,
    });
    await send(5, 10);
    await expectOk(await resizing);
    await send(10, 15);

    const byKey = bodiesByKey(await received(queue, 'slow', keys.length * 15));
    for (const key of keys) {
      expect(byKey[key]).toEqual(Array.from({ length: 15 }, (_, n) => n));
    }

    const settled = await waitFor(
      () => overview(queue),
      (current) => current.epochs.length === 1
    );
    expect(settled.epochs[0]?.count).toBe(5);
    expect(settled.targets['slow']?.deliverFromEpoch).toBe(
      settled.epochs[0]?.epoch
    );
  });

  it('advances a drained epoch without waiting for the telemetry interval', async () => {
    const queue = await createQueue({ partitions: { min: 1, max: 2 } });
    // Model the slow telemetry of a wide queue without creating thousands of
    // Durable Objects in the test. The rest of the resize is unchanged.
    await runInDurableObject(orchestrators().getByName(queue), (instance) => {
      const control = instance as unknown as {
        partitionConfig(): PartitionConfig;
      };
      const partitionConfig = control.partitionConfig.bind(control);
      control.partitionConfig = () => ({
        ...partitionConfig(),
        sampleIntervalMs: 120_000,
      });
    });
    await addTarget(queue, 'orders', { paused: true });
    await addTarget(queue, 'other', { paused: true });

    const send = async (body: number) => {
      const response = await produce(queue, [{ key: 'same-key', body }]);
      expect(response.status).toBe(202);
      await response.body?.cancel();
    };

    await send(0);
    await expectOk(
      await admin(`/queues/${queue}/resize`, 'POST', { partitions: 2 })
    );
    await send(1);
    expect((await overview(queue)).epochs).toHaveLength(2);
    expect(await stores.getByName(queue).deliveries('orders')).toEqual([]);

    const resumeAndCheck = async (target: string) => {
      await resume(queue, target);
      const deliveries = await waitFor(
        () => stores.getByName(queue).deliveries(target),
        (entries) =>
          entries.reduce((count, entry) => count + entry.bodies.length, 0) >= 2,
        200
      );
      expect(bodiesByKey(deliveries)['same-key']).toEqual([0, 1]);
    };
    await resumeAndCheck('orders');
    const during = await overview(queue);
    expect(during.epochs).toHaveLength(2);
    expect(during.targets.orders?.deliverFromEpoch).toBe(
      during.epochs[1]?.epoch
    );
    expect(during.targets.other?.deliverFromEpoch).toBe(
      during.epochs[0]?.epoch
    );

    await resumeAndCheck('other');
    expect((await overview(queue)).epochs).toHaveLength(1);
  });

  it("stops a partition before it moves the partition's key to the next epoch", async () => {
    const queue = await createQueue({ partitions: { min: 2, max: 2 } });
    await addTarget(queue, 'orders', { paused: true });
    const layout = (await overview(queue)).epochs[0]!;
    const next = { epoch: layout.epoch + 1, count: 2 };
    const old = (index: number) => {
      const identity = { queue, epoch: layout.epoch, index };
      return {
        identity,
        stub: partitions.getByName(partitionName(identity)),
        key: Array.from({ length: 100 }, (_, number) => `key-${number}`).find(
          (key) => partitionFor(queue, layout, key).index === index
        )!,
      };
    };
    const [first, second] = [old(0), old(1)];

    // A resize stops the old partitions one after another. Here the second
    // has stopped and the orchestrator has not reached the first.
    await second.stub.stopAccepting(second.identity, next);

    // The second partition redirects its key, so this isolate now knows the
    // epoch is being replaced.
    const redirected = await produce(queue, [{ key: second.key, body: 1 }]);
    expect(redirected.status).toBe(202);

    // The first partition would still accept, from this isolate and from any
    // other. A message of its key in the next epoch could then be stored
    // before one the old partition accepts afterwards, and the old epoch is
    // delivered first. So the Worker stops the partition before the key moves.
    const moved = await produce(queue, [{ key: first.key, body: 1 }]);
    expect(moved.status).toBe(202);

    // As an isolate that has heard nothing would call it.
    const late = await first.stub.append({
      inputs: [
        {
          identity: first.identity,
          messages: [
            { id: 'late', key: first.key, body: 2, sentAt: Date.now() },
          ],
        },
      ],
      issuedAt: Date.now(),
      refused: 0,
    });
    expect(late).toMatchObject({
      success: false,
      error: { name: 'PartitionReplaced', next },
    });
    const sample = await first.stub.stopAccepting(first.identity, next);
    expect(sample.accepted).toBe(0);
  });

  it('resizes again while an earlier resize still drains, and keeps order', async () => {
    const queue = await createQueue({ partitions: { min: 1, max: 8 } });
    // Nothing drains while the target is paused, so every resize stays live.
    await addTarget(queue, 'held', { paused: true });
    const keys = Array.from({ length: 6 }, (_, index) => `key-${index}`);
    const send = async (from: number, to: number) => {
      for (let body = from; body < to; body += 1) {
        // eslint-disable-next-line no-await-in-loop
        const response = await produce(
          queue,
          keys.map((key) => ({ key, body }))
        );
        expect(response.status).toBe(202);
      }
    };
    const resizeTo = async (count: number) =>
      expectOk(
        await admin(`/queues/${queue}/resize`, 'POST', { partitions: count })
      );

    await send(0, 3);
    await resizeTo(2);
    await send(3, 6);
    await resizeTo(5);
    await send(6, 9);
    await resizeTo(3);
    await send(9, 12);
    expect(
      (await overview(queue)).epochs.map((layout) => layout.count)
    ).toEqual([1, 2, 5, 3]);

    await expectOk(
      await admin(`/queues/${queue}/targets/held/pause`, 'POST', {
        paused: false,
      })
    );
    const byKey = bodiesByKey(await received(queue, 'held', keys.length * 12));
    for (const key of keys) {
      expect(byKey[key]).toEqual(Array.from({ length: 12 }, (_, n) => n));
    }
    const settled = await waitFor(
      () => overview(queue),
      (current) => current.epochs.length === 1
    );
    expect(settled.epochs[0]?.count).toBe(3);
  });

  it('never runs more batches at once than the queue limit', async () => {
    const queue = await createQueue({
      partitions: { min: 8, max: 8 },
      maxConcurrency: 2,
    });
    await addTarget(queue, 'limited', { maxBatchSize: 1 }, { delayMs: 30 });

    const keys = Array.from({ length: 24 }, (_, index) => `key-${index}`);
    await produce(
      queue,
      keys.flatMap((key) => [
        { key, body: 0 },
        { key, body: 1 },
      ])
    );

    const byKey = bodiesByKey(await received(queue, 'limited', 48));
    for (const key of keys) {
      expect(byKey[key]).toEqual([0, 1]);
    }
    expect(
      await stores.getByName(queue).mostRunningAtOnce()
    ).toBeLessThanOrEqual(2);
  });

  it('rejects sends once a target is too far behind', async () => {
    const queue = await createQueue({ maxBacklog: 3 });
    // The first failure parks the message for a minute, and its key with it.
    await addTarget(
      queue,
      'stuck',
      { retryDelaySeconds: 60 },
      { failures: 1_000 }
    );

    const first = await produce(queue, [
      { key: 'k', body: 1 },
      { key: 'k', body: 2 },
      { key: 'k', body: 3 },
    ]);
    expect(first.status).toBe(202);
    const second = await sendOverHttp(queue, {
      key: 'k',
      messages: [{ body: 4 }],
    });
    expect(second.status).toBe(429);
    // How long to wait differs from one refusal to the next.
    const wait = Number(second.headers.get('Retry-After'));
    expect(wait).toBeGreaterThanOrEqual(20);
    expect(wait).toBeLessThanOrEqual(40);
    expect(await second.json()).toMatchObject({
      accepted: false,
      error: { name: 'Backpressure' },
      retryAfterSeconds: wait,
    });
  });

  it('forwards to another queue as a target', async () => {
    const downstream = await createQueue();
    await addTarget(downstream, 'end');
    const upstream = await createQueue();
    await expectOk(
      await admin(`/queues/${upstream}/targets/forward`, 'PUT', {
        destination: { type: 'queue', queue: downstream },
      })
    );

    await produce(upstream, [
      { key: 'k', body: 1 },
      { key: 'k', body: 2 },
    ]);
    const byKey = bodiesByKey(await received(downstream, 'end', 2));
    expect(byKey['k']).toEqual([1, 2]);
  });

  it('holds a paused target and resumes it in order', async () => {
    const queue = await createQueue();
    await addTarget(queue, 'held', { paused: true });
    await addTarget(queue, 'running');

    await produce(queue, [
      { key: 'k', body: 1 },
      { key: 'k', body: 2 },
    ]);
    await received(queue, 'running', 2);
    expect(await stores.getByName(queue).deliveries('held')).toEqual([]);

    await expectOk(
      await admin(`/queues/${queue}/targets/held/pause`, 'POST', {
        paused: false,
      })
    );
    const byKey = bodiesByKey(await received(queue, 'held', 2));
    expect(byKey['k']).toEqual([1, 2]);
  });

  it('reports cumulative counters the dashboard turns into rates', async () => {
    const queue = await createQueue({ partitions: { min: 3, max: 3 } });
    await addTarget(queue, 'counted');
    await produce(
      queue,
      Array.from({ length: 30 }, (_, body) => ({ key: `key-${body}`, body }))
    );

    const state = await waitFor(
      () => overview(queue),
      (current) => {
        const point = current.points[current.points.length - 1];
        return point?.targets['counted']?.settled === 30;
      }
    );
    const point = state.points[state.points.length - 1]!;
    expect(point.accepted).toBe(30);
    expect(point.partitions).toBe(3);
    expect(point.targets['counted']).toMatchObject({
      pending: 0,
      deadLettered: 0,
    });
  });

  it('removes a concurrency limit and a target, then deletes the queue', async () => {
    const queue = await createQueue({ maxConcurrency: 1 });
    await addTarget(queue, 'kept');
    await addTarget(queue, 'dropped');
    expect((await overview(queue)).limiters.active).toHaveLength(1);

    await expectOk(
      await admin(`/queues/${queue}`, 'PATCH', { maxConcurrency: null })
    );
    await expectOk(await admin(`/queues/${queue}/targets/dropped`, 'DELETE'));
    const state = await overview(queue);
    expect(state.limiters.active).toEqual([]);
    expect(Object.keys(state.targets)).toEqual(['kept']);

    await produce(queue, [{ key: 'k', body: 1 }]);
    await received(queue, 'kept', 1);
    expect(await stores.getByName(queue).deliveries('dropped')).toEqual([]);
    const partition = await partitionWith(queue, 1);

    await expectOk(await admin(`/queues/${queue}`, 'DELETE'));
    // The partition deletes what it held, however recent.
    await waitFor(
      () =>
        runInDurableObject(partition, (_instance, object) =>
          messagesHeld(object)
        ),
      (held) => held === 0
    );
    // A deletion can be repeated, as after one that failed halfway.
    await expectOk(await admin(`/queues/${queue}`, 'DELETE'));
    expect((await admin(`/queues/${queue}`)).status).toBe(409);
    const names = await (await admin('/queues')).json<{ name: string }[]>();
    expect(names.map((entry) => entry.name)).not.toContain(queue);
  });

  it('requires a token to send and to pull, and refuses admin requests from other sites', async () => {
    const queue = await createQueue();
    const send = (token?: string) =>
      SELF.fetch(`https://queue.test/queues/${queue}/messages`, {
        method: 'POST',
        headers:
          token === undefined ? {} : { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ key: 'k', messages: [{ body: 1 }] }),
      });
    expect((await send()).status).toBe(401);
    expect((await send('consumer')).status).toBe(401);
    expect((await send('producer')).status).toBe(202);
    const pullWithProducerToken = await SELF.fetch(
      `https://queue.test/queues/${queue}/consumers/reports/pull`,
      { method: 'POST', headers: { Authorization: 'Bearer producer' } }
    );
    expect(pullWithProducerToken.status).toBe(401);

    const fractional = await admin(`/queues/${queue}/resize`, 'POST', {
      partitions: 1.5,
    });
    expect(fractional.status).toBe(400);
    const unknownTarget = await admin(
      `/queues/${queue}/targets/missing/redrive`,
      'POST'
    );
    expect(unknownTarget.status).toBe(404);

    // The admin API leaves who may call it to what stands in front of the
    // Worker. A browser sends that sign-in with requests from any page, so
    // one that names another origin is refused.
    const resizeFrom = (origin?: string) =>
      SELF.fetch(`https://queue.test/api/queues/${queue}/resize`, {
        method: 'POST',
        headers: origin === undefined ? {} : { Origin: origin },
        body: JSON.stringify({ partitions: 1 }),
      });
    expect((await resizeFrom('https://other.test')).status).toBe(403);
    expect((await resizeFrom('https://queue.test')).status).toBe(204);
    expect((await resizeFrom()).status).toBe(204);

    const duplicate = await admin('/queues', 'POST', { name: queue });
    expect(duplicate.status).toBe(409);
    const missing = await produce('no-such-queue', [{ key: 'k', body: 1 }]);
    expect(missing.status).toBe(404);
  });
});
