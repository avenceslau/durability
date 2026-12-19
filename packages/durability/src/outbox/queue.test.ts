import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DurabilityScheduler,
  NonRetryableError,
  RetryAfterError,
  type DurabilityLifecycleEvent,
} from '../index';
import {
  DurabilityOutbox,
  OutboxTimeoutError,
  type DurabilityOutboxConfig,
  type QueuedOutboxEntry,
} from '../experimental';
import { migrateCapability } from '../migrations';
import { engineFor } from '../scheduler/index';
import { contextFor, FakeStorage } from '../test-fakes';
import { durabilityOutboxMigrations } from './migrations';
import { countRowsWritten } from './test-support';

type Order = { order: string };

type Received = Pick<QueuedOutboxEntry<Order>, 'key' | 'value' | 'attempt'>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const clearInMemoryTimers = (): void => {
  const now = Date.now();
  vi.clearAllTimers();
  vi.setSystemTime(now);
};

const deferred = () => {
  let resolve!: () => void;

  const promise = new Promise<void>((onResolve) => {
    resolve = onResolve;
  });

  return { promise, resolve };
};

const consoleErrors = () =>
  vi.spyOn(console, 'error').mockImplementation(() => undefined);

const reports = (
  errors: ReturnType<typeof consoleErrors>,
  event: string
): number =>
  errors.mock.calls.filter(([report]) => report?.event === event).length;

const entryRows = (storage: FakeStorage) =>
  storage.sql
    .exec<{
      channel: string;
      position: number;
      entry_key: string;
      attempt: number;
    }>(
      `SELECT channel, position, entry_key, attempt FROM durability_outbox_queue
       ORDER BY channel, position`
    )
    .toArray();

type QueueConfig<Reply = unknown> = Extract<
  DurabilityOutboxConfig<Order, Reply>,
  { mode: 'queue' }
>;

type Options<Reply = unknown> = Omit<
  QueueConfig<Reply>,
  'scheduler' | 'context' | 'mode'
>;

const setup = (storage = new FakeStorage()) => {
  const scheduler = new DurabilityScheduler({ context: contextFor(storage) });
  const events: DurabilityLifecycleEvent[] = [];

  const outbox = (options: Options) =>
    new DurabilityOutbox<Order>({
      scheduler,
      mode: 'queue',
      onLifecycleEvent: (event) => {
        events.push(event);
      },
      ...options,
    });

  return {
    storage,
    scheduler,
    events,
    outbox,
  };
};

const received = (entry: QueuedOutboxEntry<Order>): Received => ({
  key: entry.key,
  value: entry.value,
  attempt: entry.attempt,
});

const stageTwoOrders = async (orders: DurabilityOutbox<Order>) => {
  await orders.stage('first', { order: 'A' });
  await orders.stage('second', { order: 'B' });
};

const rejectOrder =
  (deliveries: Received[], refused: string) =>
  (entry: QueuedOutboxEntry<Order>) => {
    deliveries.push(received(entry));

    if (entry.value.order === refused) {
      throw new NonRetryableError('unknown order');
    }
  };

const retriedHead = [
  ['first', 1],
  ['first', 2],
  ['second', 1],
];

describe('DurabilityOutbox in queue mode', () => {
  it('delivers a channel’s entries one at a time, in the order they were staged', async () => {
    const { outbox } = setup();
    const deliveries: Received[] = [];
    const finish = [deferred(), deferred()];

    const orders = outbox({
      deliver: async (entry) => {
        deliveries.push(received(entry));
        await finish[deliveries.length - 1]?.promise;
      },
    });

    await stageTwoOrders(orders);
    await vi.advanceTimersByTimeAsync(0);

    expect(deliveries).toEqual([
      {
        key: 'first',
        value: { order: 'A' },
        attempt: 1,
      },
    ]);

    finish[0]?.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(deliveries.map((entry) => entry.key)).toEqual(['first', 'second']);

    finish[1]?.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(deliveries).toHaveLength(2);
  });

  it('returns the position of the entry in its channel and rejects an empty key', async () => {
    const { outbox } = setup();
    const deliveries: Received[] = [];

    const orders = outbox({
      deliver: (entry) => {
        deliveries.push(received(entry));
      },
    });

    expect(await orders.stage('order:7:0', { order: 'A' })).toBe(1);
    expect(orders.stageSync('order:8:0', { order: 'B' })).toBe(2);
    await vi.advanceTimersByTimeAsync(0);

    expect(deliveries.map((entry) => entry.key)).toEqual([
      'order:7:0',
      'order:8:0',
    ]);
    expect(() => orders.stageSync('', { order: 'C' })).toThrow(
      'Outbox keys must be non-empty strings'
    );
  });

  it('retries the head before the next entry is delivered', async () => {
    const { outbox } = setup();
    const deliveries: Received[] = [];

    const orders = outbox({
      retries: { delay: () => 5_000 },
      deliver: (entry) => {
        deliveries.push(received(entry));

        if (deliveries.length === 1) {
          throw new Error('sink unavailable');
        }
      },
    });

    await stageTwoOrders(orders);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(deliveries.map(({ key, attempt }) => [key, attempt])).toEqual([
      ['first', 1],
    ]);

    await vi.advanceTimersByTimeAsync(1);
    expect(deliveries.map(({ key, attempt }) => [key, attempt])).toEqual(
      retriedHead
    );
  });

  it('keeps every staged value under its own key, however alike', async () => {
    const { storage, outbox } = setup();
    const deliveries: Received[] = [];

    const orders = outbox({
      deliver: (entry) => {
        deliveries.push(received(entry));
      },
    });

    await orders.stage('first', { order: 'A' });
    await orders.stage('second', { order: 'A' });

    expect(entryRows(storage).map((row) => row.position)).toEqual([1, 2]);

    await vi.advanceTimersByTimeAsync(0);
    expect(deliveries).toEqual([
      {
        key: 'first',
        value: { order: 'A' },
        attempt: 1,
      },
      {
        key: 'second',
        value: { order: 'A' },
        attempt: 1,
      },
    ]);
    expect(entryRows(storage)).toEqual([]);
  });

  it('delivers an entry again with the same key and attempt after an eviction', async () => {
    const storage = new FakeStorage();
    const deliveries: Received[] = [];

    const first = setup(storage).outbox({
      deliver: (entry) => {
        deliveries.push(received(entry));

        return new Promise<void>(() => undefined);
      },
    });

    await first.stage('entry', { order: 'A' });
    await vi.advanceTimersByTimeAsync(0);
    clearInMemoryTimers();

    const second = setup(storage).outbox({
      deliver: (entry) => {
        deliveries.push(received(entry));
      },
    });

    await second.alarm();

    expect(deliveries).toEqual([
      {
        key: 'entry',
        value: { order: 'A' },
        attempt: 1,
      },
      {
        key: 'entry',
        value: { order: 'A' },
        attempt: 1,
      },
    ]);
    expect(entryRows(storage)).toEqual([]);
  });

  it('dead-letters a head that used its attempts and delivers the rest', async () => {
    const { storage, events, outbox } = setup();
    const errors = consoleErrors();
    const deliveries: Received[] = [];

    const orders = outbox({
      retries: { maxAttempts: 2, delay: () => 1_000 },
      deliver: (entry) => {
        deliveries.push(received(entry));

        if (entry.value.order === 'A') {
          throw new Error('rejected by the sink');
        }
      },
    });

    await stageTwoOrders(orders);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(deliveries.map(({ key, attempt }) => [key, attempt])).toEqual(
      retriedHead
    );
    expect(entryRows(storage)).toEqual([]);
    expect(
      events.filter(
        (event) => event.type === 'attempt_settled' && event.id === 'first'
      )
    ).toMatchObject([
      { outcome: 'retry_scheduled', attempt: 1 },
      {
        outcome: 'failed',
        attempt: 2,
        error: { name: 'Error', message: 'rejected by the sink' },
      },
    ]);
    expect(reports(errors, 'durability.outbox.dead_lettered')).toBe(1);
  });

  it('dead-letters an entry at once on a non-retryable error', async () => {
    const { events, outbox } = setup();
    consoleErrors();
    const deliveries: Received[] = [];

    const orders = outbox({
      deliver: rejectOrder(deliveries, 'A'),
    });

    await orders.stage('a', { order: 'A' });
    await orders.stage('b', { order: 'B' });
    await vi.advanceTimersByTimeAsync(0);

    expect(deliveries.map(({ value, attempt }) => [value, attempt])).toEqual([
      [{ order: 'A' }, 1],
      [{ order: 'B' }, 1],
    ]);
    expect(
      events.find(
        (event) =>
          event.type === 'attempt_settled' && event.outcome === 'failed'
      )
    ).toMatchObject({
      error: { name: 'NonRetryableError', message: 'unknown order' },
    });
  });

  it('rounds a fractional retry floor up and lets the queue drain', async () => {
    const { storage, outbox } = setup();
    const attempts: Array<[string, number]> = [];
    const dead = vi.fn();

    const orders = outbox({
      retries: { maxAttempts: 2, delay: () => 0 },
      deliver: ({ key, attempt }) => {
        attempts.push([key, attempt]);

        if (key === 'first') {
          throw new RetryAfterError('busy', 1.25);
        }
      },
      onDeadLettered: dead,
    });

    await stageTwoOrders(orders);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toEqual([['first', 1]]);
    expect(entryRows(storage)).toMatchObject([{ attempt: 1 }, { attempt: 0 }]);

    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toEqual(retriedHead);
    expect(dead).toHaveBeenCalledOnce();
    expect(entryRows(storage)).toEqual([]);
  });

  it.each([
    { delay: -1, floor: 90_000, expected: 90_000 },
    { delay: 0, floor: 2 ** 31, expected: 2 ** 31 - 1 },
  ])(
    'schedules a retry floor of $floor with policy $delay',
    async ({ delay, floor, expected }) => {
      const { events, outbox } = setup();

      const orders = outbox({
        retries: { delay: () => delay },
        deliver: () => {
          throw new RetryAfterError('busy', floor);
        },
      });

      await orders.stage('a', { order: 'A' });
      await vi.advanceTimersByTimeAsync(0);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'attempt_settled',
          outcome: 'retry_scheduled',
          nextAttemptAt: Date.now() + expected,
        })
      );
    }
  );

  it('settles with the stored attempt even if deliver edits its entry', async () => {
    const { events, outbox } = setup();
    const attempts: number[] = [];
    const dead = vi.fn();

    const orders = outbox({
      retries: { maxAttempts: 2, delay: () => 1 },
      deliver: (entry) => {
        attempts.push(entry.attempt);
        entry.attempt = 5;
        throw new Error('busy');
      },
      onDeadLettered: dead,
    });

    await orders.stage('a', { order: 'A' });
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toEqual([1, 2]);
    expect(dead).toHaveBeenCalledWith(
      expect.objectContaining({ attempt: 2 }),
      expect.objectContaining({ message: 'busy' })
    );
    expect(
      events.filter((event) => event.type === 'attempt_settled')
    ).toMatchObject([
      { attempt: 1, outcome: 'retry_scheduled' },
      { attempt: 2, outcome: 'failed' },
    ]);
  });

  it('waits at least the retry-after delay of the error', async () => {
    const { storage, events, outbox } = setup();
    const attempts: number[] = [];

    const orders = outbox({
      retries: { delay: () => 1_000 },
      deliver: (entry) => {
        attempts.push(entry.attempt);

        if (entry.attempt === 1) {
          throw new RetryAfterError('rate limited', 30_000);
        }
      },
    });

    await orders.stage('a', { order: 'A' });
    await vi.advanceTimersByTimeAsync(0);

    expect(
      events.find(
        (event) =>
          event.type === 'attempt_settled' &&
          event.outcome === 'retry_scheduled'
      )
    ).toMatchObject({ nextAttemptAt: Date.now() + 30_000 });

    await vi.advanceTimersByTimeAsync(29_999);
    await orders.alarm();
    expect(attempts).toEqual([1]);

    await vi.advanceTimersByTimeAsync(1);
    await orders.alarm();
    expect(attempts).toEqual([1, 2]);
    expect(entryRows(storage)).toEqual([]);
  });

  it('aborts the signal of an attempt that times out and retries it', async () => {
    const { events, outbox } = setup();
    let firstSignal: AbortSignal | undefined;

    const orders = outbox({
      attemptTimeoutMs: 1_000,
      retries: { delay: () => 0 },
      deliver: ({ attempt, signal }) => {
        if (attempt > 1) {
          return undefined;
        }

        firstSignal = signal;

        return new Promise<void>(() => undefined);
      },
    });

    await orders.stage('a', { order: 'A' });
    await vi.advanceTimersByTimeAsync(999);
    expect(firstSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(firstSignal?.reason).toBeInstanceOf(OutboxTimeoutError);

    await vi.advanceTimersByTimeAsync(0);
    expect(
      events.flatMap((event) =>
        event.type === 'attempt_settled' ? [event.outcome] : []
      )
    ).toEqual(['retry_scheduled', 'completed']);
  });

  it('delivers each channel independently', async () => {
    const { outbox } = setup();
    const delivered: string[] = [];

    const stuck = outbox({
      channel: 'shipments',
      deliver: () => new Promise<void>(() => undefined),
    });

    const orders = outbox({
      channel: 'orders',
      deliver: (entry) => {
        delivered.push(entry.value.order);
      },
    });

    await stuck.stage('s', { order: 'S' });
    await orders.stage('a', { order: 'A' });
    await orders.stage('b', { order: 'B' });
    await vi.advanceTimersByTimeAsync(0);

    expect(delivered).toEqual(['A', 'B']);
  });

  it('retains the entries of a channel no outbox attaches until one does', async () => {
    const storage = new FakeStorage();
    const errors = consoleErrors();
    const delivered: string[] = [];

    const removed = setup(storage).outbox({
      channel: 'shipments',
      deliver: () => new Promise<void>(() => undefined),
    });

    await removed.stage('s', { order: 'S' });
    clearInMemoryTimers();

    const remaining = setup(storage).outbox({
      channel: 'orders',
      deliver: (entry) => {
        delivered.push(entry.value.order);
      },
    });

    await remaining.alarm();
    await remaining.alarm();

    expect(entryRows(storage)).toMatchObject([
      { channel: 'shipments', attempt: 0 },
    ]);
    expect(reports(errors, 'durability.channel_missing')).toBe(1);
    expect(storage.alarmAt).toBeNull();

    clearInMemoryTimers();

    const returned = setup(storage).outbox({
      channel: 'shipments',
      deliver: (entry) => {
        delivered.push(entry.value.order);
      },
    });

    await returned.alarm();
    expect(delivered).toEqual(['S']);
    expect(entryRows(storage)).toEqual([]);
  });

  it('keeps what a channel staged in this mode when the channel moves to replace mode', async () => {
    const storage = new FakeStorage();

    const queue = setup(storage).outbox({
      channel: 'orders',
      deliver: () => new Promise<void>(() => undefined),
    });

    await queue.stage('a', { order: 'A' });
    clearInMemoryTimers();

    const published: string[] = [];

    const replace = new DurabilityOutbox<Order>({
      scheduler: setup(storage).scheduler,
      channel: 'orders',
      publish: (entries) => {
        published.push(...entries.map((entry) => entry.key));
      },
    });

    await replace.stage('b', { order: 'B' });
    await vi.advanceTimersByTimeAsync(0);

    expect(published).toEqual(['b']);
    expect(entryRows(storage)).toMatchObject([
      {
        channel: 'orders',
        entry_key: 'a',
        attempt: 0,
      },
    ]);
  });

  it('waits before delivering again an entry whose settlement could not be written', async () => {
    const { storage, outbox } = setup();
    const errors = consoleErrors();
    const attempts: number[] = [];

    const orders = outbox({
      deliver: (entry) => {
        attempts.push(entry.attempt);
      },
    });

    await orders.stage('a', { order: 'A' });
    vi.spyOn(storage, 'transactionSync').mockImplementationOnce(() => {
      throw new Error('storage unavailable');
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(attempts).toEqual([1]);
    expect(reports(errors, 'durability.outbox.settle_failed')).toBe(1);

    const failedAt = Date.now();
    await orders.alarm();
    expect(storage.alarmAt).toBe(failedAt + 15_000);

    await vi.advanceTimersByTimeAsync(14_999);
    await orders.alarm();
    expect(attempts).toEqual([1]);

    await vi.advanceTimersByTimeAsync(1);
    await orders.alarm();
    expect(attempts).toEqual([1, 1]);
    expect(entryRows(storage)).toEqual([]);
  });

  it('writes one row per stage, per failed attempt and per settlement', async () => {
    const { storage, outbox } = setup();
    const finish = [deferred(), deferred()];
    let calls = 0;

    const orders = outbox({
      retries: { delay: () => 1_000 },
      deliver: async () => {
        calls += 1;
        await finish[calls - 1]?.promise;

        if (calls === 1) {
          throw new Error('sink unavailable');
        }
      },
    });

    const written = countRowsWritten(storage);
    await orders.stage('a', { order: 'A' });
    expect(written.total()).toBe(1);

    written.reset();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    expect(written.total()).toBe(0);

    finish[0]?.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(written.total()).toBe(1);

    written.reset();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toBe(2);
    finish[1]?.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(written.total()).toBe(1);
    expect(entryRows(storage)).toEqual([]);
  });

  it('emits the lifecycle of an entry under the outbox entry kind', async () => {
    const { events, outbox } = setup();

    const orders = outbox({
      channel: 'orders',
      deliver: () => undefined,
    });

    await orders.stage('entry', { order: 'A' });
    await vi.advanceTimersByTimeAsync(0);

    expect(events).toMatchObject([
      {
        entityKind: 'outbox_entry',
        channel: 'orders',
        mode: 'queue',
        id: 'entry',
        generation: '1',
        type: 'registered',
        attempt: 0,
      },
      {
        id: 'entry',
        type: 'attempt_started',
        attempt: 1,
      },
      {
        id: 'entry',
        type: 'attempt_settled',
        attempt: 1,
        outcome: 'completed',
      },
    ]);
  });

  it('refuses an older deployment while a queue entry awaits delivery', async () => {
    const storage = new FakeStorage();
    const { outbox } = setup(storage);
    const deliver = vi.fn(async () => undefined);
    const orders = outbox({ deliver });
    orders.stageSync('invoice', { order: 'A' });

    const queueMigration = 'durability_0035_create_outbox_queue';
    const names = durabilityOutboxMigrations.map(({ name }) => name);

    const previous = durabilityOutboxMigrations.slice(
      0,
      names.indexOf(queueMigration)
    );

    const downgrade = () =>
      migrateCapability(
        contextFor(storage).storage,
        'outbox',
        previous,
        undefined
      );

    expect(downgrade).toThrow('cannot_downgrade_pending_outbox_queue');
    expect(entryRows(storage)).toMatchObject([{ entry_key: 'invoice' }]);

    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledOnce();
    expect(downgrade().rolledBack).toContain(queueMigration);
  });

  it('creates its table in a migration that reverts', () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);

    const tables = () =>
      storage.sql
        .exec<{ name: string }>(
          `SELECT name FROM sqlite_master
           WHERE type = 'table' AND name LIKE 'durability_%outbox%'
           ORDER BY name`
        )
        .toArray()
        .map((row) => row.name);

    const migration = 'durability_0035_create_outbox_queue';
    const names = durabilityOutboxMigrations.map(({ name }) => name);
    const before = names[names.indexOf(migration) - 1]!;

    DurabilityOutbox.migrate(context, before);
    expect(tables()).toEqual(['durability_outbox', 'durability_outbox_seq']);

    expect(DurabilityOutbox.migrate(context, migration)).toEqual({
      applied: [migration],
      rolledBack: [],
    });
    expect(tables()).toEqual([
      'durability_outbox',
      'durability_outbox_queue',
      'durability_outbox_seq',
    ]);

    expect(DurabilityOutbox.migrate(context, before)).toEqual({
      applied: [],
      rolledBack: [migration],
    });
    expect(tables()).toEqual(['durability_outbox', 'durability_outbox_seq']);
  });

  it('rejects invalid configuration', () => {
    const scheduler = new DurabilityScheduler({
      context: contextFor(new FakeStorage()),
    });

    const create = (options: Omit<Options, 'deliver'> = {}) =>
      new DurabilityOutbox<Order>({
        scheduler,
        mode: 'queue',
        deliver: () => undefined,
        ...options,
      });

    expect(
      () =>
        // @ts-expect-error untyped callers can omit deliver
        new DurabilityOutbox<Order>({ scheduler, mode: 'queue' })
    ).toThrow('Outbox requires a deliver function for queue mode');
    expect(() => create({ channel: '' })).toThrow(
      'Outbox channel must be a non-empty string'
    );
    expect(() => create({ attemptTimeoutMs: 0 })).toThrow(
      'attemptTimeoutMs must be a positive integer'
    );
    expect(() => create({ attemptTimeoutMs: 2 ** 31 })).toThrow(
      'attemptTimeoutMs must be at most 2147483647'
    );
    expect(() => create({ retries: { maxAttempts: 0 } })).toThrow(
      'retries.maxAttempts must be a positive integer'
    );
    expect(() =>
      // @ts-expect-error untyped callers can pass a delay that is not a function
      create({ retries: { delay: 5 } })
    ).toThrow('retries.delay must be a function');

    expect(() =>
      // @ts-expect-error untyped callers can pass a non-function
      create({ onDelivered: 'replies' })
    ).toThrow('onDelivered must be a function');
    expect(() =>
      // @ts-expect-error untyped callers can pass a non-function
      create({ channel: 'other', onDeadLettered: 1 })
    ).toThrow('onDeadLettered must be a function');

    create({ channel: 'orders' });
    expect(() => create({ channel: 'orders' })).toThrow(
      'An outbox for channel "orders" is already attached to this scheduler'
    );
  });
});

describe('DurabilityOutbox staging a key again in queue mode', () => {
  const registeredKeys = (events: DurabilityLifecycleEvent[]): string[] =>
    events.flatMap((event) => (event.type === 'registered' ? [event.id] : []));

  it('keeps the first insertion when a getter stages the same key', async () => {
    const { events, outbox, storage } = setup();
    const delivered: string[] = [];

    const orders = outbox({
      deliver: ({ value }) => {
        delivered.push(value.order);
      },
    });

    const position = orders.stageSync('a', {
      get order() {
        orders.stageSync('b', { order: 'before' });
        orders.stageSync('a', { order: 'inner' });

        return 'outer';
      },
    });

    expect(position).toBe(2);
    expect(entryRows(storage)).toMatchObject([
      { entry_key: 'b', position: 1 },
      { entry_key: 'a', position: 2 },
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(registeredKeys(events)).toEqual(['b', 'a']);
    expect(delivered).toEqual(['before', 'inner']);
  });

  it('appends after a getter rolls back its own stage of the same key', async () => {
    const { events, outbox, storage } = setup();
    const deliver = vi.fn();
    const orders = outbox({ deliver });

    const position = orders.stageSync('a', {
      get order() {
        expect(() =>
          storage.transactionSync(() => {
            orders.stageSync('a', { order: 'rolled back' });

            throw new Error('rollback');
          })
        ).toThrow('rollback');

        return 'outer';
      },
    });

    expect(position).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(registeredKeys(events)).toEqual(['a']);
    expect(deliver).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ value: { order: 'outer' } })
    );
  });

  it('does not inspect a duplicate value', async () => {
    const { outbox } = setup();
    const orders = outbox({ deliver: () => undefined });

    const duplicate = {
      get order(): string {
        throw new Error('unexpected inspection');
      },
    };

    orders.stageSync('a', { order: 'first' });
    expect(orders.stageSync('a', duplicate)).toBe(1);
    expect(await orders.stage('a', duplicate)).toBe(1);
  });

  it('writes nothing while the entry waits behind another, and keeps its first value', async () => {
    const { storage, events, outbox } = setup();
    const deliveries: Received[] = [];
    const head = deferred();

    const orders = outbox({
      deliver: async (entry) => {
        deliveries.push(received(entry));
        await head.promise;
      },
    });

    await orders.stage('head', { order: 'H' });
    const position = await orders.stage('a', { order: 'A' });
    await vi.advanceTimersByTimeAsync(0);
    const written = countRowsWritten(storage);

    expect(await orders.stage('a', { order: 'changed' })).toBe(position);
    expect(orders.stageSync('a', { order: 'changed' })).toBe(position);
    await vi.advanceTimersByTimeAsync(0);
    expect(written.total()).toBe(0);

    head.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(deliveries).toEqual([
      {
        key: 'head',
        value: { order: 'H' },
        attempt: 1,
      },
      {
        key: 'a',
        value: { order: 'A' },
        attempt: 1,
      },
    ]);
    expect(registeredKeys(events)).toEqual(['head', 'a']);
  });

  it('writes nothing while the entry is being delivered or waits for its retry', async () => {
    const { storage, events, outbox } = setup();
    const attempts: number[] = [];
    const firstAttempt = deferred();

    const orders = outbox({
      retries: { delay: () => 5_000 },
      deliver: async (entry) => {
        attempts.push(entry.attempt);

        if (entry.attempt === 1) {
          await firstAttempt.promise;

          throw new Error('sink unavailable');
        }
      },
    });

    await orders.stage('a', { order: 'A' });
    await vi.advanceTimersByTimeAsync(0);
    const written = countRowsWritten(storage);

    expect(await orders.stage('a', { order: 'A' })).toBe(1);
    expect(written.total()).toBe(0);

    firstAttempt.resolve();
    await vi.advanceTimersByTimeAsync(0);
    written.reset();

    expect(await orders.stage('a', { order: 'A' })).toBe(1);
    expect(written.total()).toBe(0);
    expect(entryRows(storage)).toMatchObject([{ entry_key: 'a', attempt: 1 }]);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(attempts).toEqual([1, 2]);
    expect(registeredKeys(events)).toEqual(['a']);
  });

  it('appends a new entry once the one under the key was delivered or dead-lettered', async () => {
    const { storage, events, outbox } = setup();
    consoleErrors();
    const deliveries: Received[] = [];

    const orders = outbox({
      deliver: rejectOrder(deliveries, 'refused'),
    });

    await orders.stage('a', { order: 'A' });
    await vi.advanceTimersByTimeAsync(0);
    await orders.stage('a', { order: 'refused' });
    await vi.advanceTimersByTimeAsync(0);
    await orders.stage('a', { order: 'A again' });
    await vi.advanceTimersByTimeAsync(0);

    expect(deliveries).toEqual([
      {
        key: 'a',
        value: { order: 'A' },
        attempt: 1,
      },
      {
        key: 'a',
        value: { order: 'refused' },
        attempt: 1,
      },
      {
        key: 'a',
        value: { order: 'A again' },
        attempt: 1,
      },
    ]);
    expect(registeredKeys(events)).toEqual(['a', 'a', 'a']);
    expect(entryRows(storage)).toEqual([]);
  });

  it('holds a key for its own channel only', async () => {
    const { storage, outbox } = setup();
    const stuck = () => new Promise<void>(() => undefined);
    const orders = outbox({ channel: 'orders', deliver: stuck });
    const shipments = outbox({ channel: 'shipments', deliver: stuck });

    await orders.stage('a', { order: 'A' });
    await shipments.stage('a', { order: 'A' });
    await orders.stage('a', { order: 'A' });

    expect(
      entryRows(storage).map((row) => [row.channel, row.entry_key])
    ).toEqual([
      ['orders', 'a'],
      ['shipments', 'a'],
    ]);
  });

  it('announces a key staged again in a rolled-back transaction only once it is staged for good', async () => {
    const { storage, events, outbox } = setup();

    const orders = outbox({
      deliver: () => new Promise<void>(() => undefined),
    });

    expect(() =>
      storage.transactionSync(() => {
        orders.stageSync('a', { order: 'A' });

        throw new Error('order refused');
      })
    ).toThrow('order refused');
    await vi.advanceTimersByTimeAsync(0);
    expect(registeredKeys(events)).toEqual([]);

    orders.stageSync('a', { order: 'A' });
    orders.stageSync('a', { order: 'A' });
    await vi.advanceTimersByTimeAsync(0);

    expect(registeredKeys(events)).toEqual(['a']);
    expect(entryRows(storage)).toMatchObject([{ entry_key: 'a', position: 1 }]);
  });

  it('announces only the committed stage when a rolled-back one had the same position, key, value and time', async () => {
    const { storage, events, outbox } = setup();
    let rolledBackPosition: number | undefined;

    const orders = outbox({
      deliver: () => new Promise<void>(() => undefined),
    });

    expect(() =>
      storage.transactionSync(() => {
        rolledBackPosition = orders.stageSync('a', { order: 'A' });

        throw new Error('order refused');
      })
    ).toThrow('order refused');

    expect(orders.stageSync('a', { order: 'A' })).toBe(rolledBackPosition);
    await vi.advanceTimersByTimeAsync(0);

    const registered = events.filter((event) => event.type === 'registered');
    expect(registered).toHaveLength(1);
    expect(registered[0]).toMatchObject({
      id: 'a',
      generation: '1',
      timestamp: Date.now(),
    });
    expect(entryRows(storage)).toMatchObject([{ entry_key: 'a', position: 1 }]);
  });
});

describe('DurabilityOutbox.stageSync in queue mode', () => {
  const shipmentRows = (storage: FakeStorage) =>
    storage.sql.exec('SELECT id FROM shipments').toArray();

  const fixture = () => {
    const queue = setup();
    const delivered: string[] = [];

    const shipments = queue.outbox({
      deliver: (entry) => {
        delivered.push(entry.value.order);
      },
    });

    queue.storage.sql.exec(
      'CREATE TABLE shipments (id TEXT PRIMARY KEY) WITHOUT ROWID'
    );

    return {
      storage: queue.storage,
      scheduler: queue.scheduler,
      events: queue.events,
      delivered,
      shipments,
    };
  };

  it('commits with the caller’s own write and starts delivery from memory', async () => {
    const queue = fixture();
    const written = countRowsWritten(queue.storage);
    const setAlarm = vi.spyOn(queue.storage, 'setAlarm');

    queue.storage.transactionSync(() => {
      queue.storage.sql.exec("INSERT INTO shipments (id) VALUES ('S1')");
      queue.shipments.stageSync('s1', { order: 'S1' });
    });

    expect(written.total()).toBe(2);
    expect(shipmentRows(queue.storage)).toEqual([{ id: 'S1' }]);
    expect(entryRows(queue.storage)).toMatchObject([{ entry_key: 's1' }]);
    expect(setAlarm).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(0);
    expect(queue.delivered).toEqual(['S1']);
    expect(queue.events).toMatchObject([
      { id: 's1', type: 'registered' },
      { id: 's1', type: 'attempt_started' },
      {
        id: 's1',
        type: 'attempt_settled',
        outcome: 'completed',
      },
    ]);
    expect(setAlarm).toHaveBeenCalledTimes(1);
    expect(queue.storage.alarmAt).toBeNull();
  });

  it('leaves no trace when the caller’s transaction rolls back', async () => {
    const queue = fixture();

    expect(() =>
      queue.storage.transactionSync(() => {
        queue.storage.sql.exec("INSERT INTO shipments (id) VALUES ('S1')");
        queue.shipments.stageSync('s1', { order: 'S1' });

        throw new Error('shipment rejected');
      })
    ).toThrow('shipment rejected');

    expect(shipmentRows(queue.storage)).toEqual([]);
    expect(entryRows(queue.storage)).toEqual([]);
    expect(queue.storage.alarmAt).toBeNull();

    await vi.advanceTimersByTimeAsync(0);
    expect(queue.delivered).toEqual([]);
    expect(queue.events).toEqual([]);
    expect(queue.storage.alarmAt).toBeNull();
  });

  it('joins a synchronous commit of another helper', async () => {
    const queue = fixture();
    const engine = engineFor({ scheduler: queue.scheduler });

    expect(() =>
      engine.commit(() => {
        queue.shipments.stageSync('s1', { order: 'S1' });

        throw new Error('transition refused');
      })
    ).toThrow('transition refused');

    engine.commit(() => queue.shipments.stageSync('s2', { order: 'S2' }));
    await vi.advanceTimersByTimeAsync(0);

    expect(queue.delivered).toEqual(['S2']);
    expect(
      queue.events.map((event) => [event.type, 'id' in event && event.id])
    ).toEqual([
      ['registered', 's2'],
      ['attempt_started', 's2'],
      ['attempt_settled', 's2'],
    ]);
    expect(entryRows(queue.storage)).toEqual([]);
  });
});

describe('DurabilityOutbox replies in queue mode', () => {
  type Reply = { tracking: string };

  const replyRows = (storage: FakeStorage) =>
    storage.sql
      .exec('SELECT id, tracking FROM replies ORDER BY rowid')
      .toArray();

  const fixture = (
    options: Partial<Options<Reply>> = {},
    storage = new FakeStorage()
  ) => {
    const scheduler = new DurabilityScheduler({ context: contextFor(storage) });
    const deliveries: Received[] = [];

    storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS replies (id TEXT NOT NULL, tracking TEXT NOT NULL)'
    );

    const shipments = new DurabilityOutbox<Order, Reply>({
      scheduler,
      mode: 'queue',
      deliver: (entry) => {
        deliveries.push(received(entry));

        return { tracking: `T-${entry.value.order}` };
      },
      onDelivered: (entry, reply) => {
        storage.sql.exec(
          'INSERT INTO replies (id, tracking) VALUES (?, ?)',
          entry.key,
          reply.tracking
        );
      },
      ...options,
    });

    return {
      storage,
      deliveries,
      shipments,
    };
  };

  it('commits the handler’s write with the deletion of the entry', async () => {
    const { storage, shipments } = fixture();
    await shipments.stage('entry', { order: 'A' });
    const written = countRowsWritten(storage);
    await vi.advanceTimersByTimeAsync(0);

    expect(written.total()).toBe(2);
    expect(replyRows(storage)).toEqual([{ id: 'entry', tracking: 'T-A' }]);
    expect(entryRows(storage)).toEqual([]);
  });

  it('rolls back the settlement and delivers again when the handler throws', async () => {
    const errors = consoleErrors();
    let failures = 1;

    const { storage, deliveries, shipments } = fixture({
      onDelivered: (entry, reply) => {
        storage.sql.exec(
          'INSERT INTO replies (id, tracking) VALUES (?, ?)',
          entry.key,
          reply.tracking
        );

        if (failures > 0) {
          failures -= 1;

          throw new Error('order not found');
        }
      },
    });

    await shipments.stage('entry', { order: 'A' });
    await vi.advanceTimersByTimeAsync(0);

    expect(replyRows(storage)).toEqual([]);
    expect(entryRows(storage)).toMatchObject([{ entry_key: 'entry' }]);
    expect(reports(errors, 'durability.outbox.settle_failed')).toBe(1);

    await vi.advanceTimersByTimeAsync(15_000);
    await shipments.alarm();

    expect(deliveries).toEqual([
      {
        key: 'entry',
        value: { order: 'A' },
        attempt: 1,
      },
      {
        key: 'entry',
        value: { order: 'A' },
        attempt: 1,
      },
    ]);
    expect(replyRows(storage)).toEqual([{ id: 'entry', tracking: 'T-A' }]);
    expect(entryRows(storage)).toEqual([]);
  });

  it('hands each reply over in the order the entries were staged', async () => {
    const { storage, shipments } = fixture();

    await shipments.stage('a', { order: 'A' });
    await shipments.stage('b', { order: 'B' });
    await shipments.stage('c', { order: 'C' });
    await vi.advanceTimersByTimeAsync(0);

    expect(replyRows(storage)).toEqual([
      { id: 'a', tracking: 'T-A' },
      { id: 'b', tracking: 'T-B' },
      { id: 'c', tracking: 'T-C' },
    ]);
  });

  it('delivers again and hands the reply over after an eviction before the settlement', async () => {
    const storage = new FakeStorage();

    const deliver = vi.fn(() => new Promise<Reply>(() => undefined));
    const first = fixture({ deliver }, storage);

    await first.shipments.stage('entry', { order: 'A' });
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'entry', attempt: 1 })
    );
    clearInMemoryTimers();

    const second = fixture({}, storage);
    await second.shipments.alarm();

    expect(second.deliveries).toEqual([
      {
        key: 'entry',
        value: { order: 'A' },
        attempt: 1,
      },
    ]);
    expect(replyRows(storage)).toEqual([{ id: 'entry', tracking: 'T-A' }]);
  });

  it('hands a dead-lettered entry and its error to onDeadLettered and moves on', async () => {
    const errors = consoleErrors();
    const deadLetters: Array<[string, unknown]> = [];

    const { storage, shipments } = fixture({
      deliver: (entry) => {
        if (entry.value.order === 'A') {
          throw new NonRetryableError('address unknown');
        }

        return { tracking: `T-${entry.value.order}` };
      },
      onDeadLettered: (entry, error) => {
        deadLetters.push([entry.key, error]);
      },
    });

    await shipments.stage('first', { order: 'A' });
    await shipments.stage('second', { order: 'B' });
    await vi.advanceTimersByTimeAsync(0);

    expect(deadLetters).toEqual([
      ['first', { name: 'NonRetryableError', message: 'address unknown' }],
    ]);
    expect(replyRows(storage)).toEqual([{ id: 'second', tracking: 'T-B' }]);
    expect(reports(errors, 'durability.outbox.dead_lettered')).toBe(0);
  });

  it('fails the settlement of a handler that returns a promise', async () => {
    const errors = consoleErrors();

    const { storage, shipments } = fixture({
      onDelivered: async () => undefined,
    });

    await shipments.stage('entry', { order: 'A' });
    await vi.advanceTimersByTimeAsync(0);

    expect(entryRows(storage)).toMatchObject([{ entry_key: 'entry' }]);
    expect(errors).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'durability.outbox.settle_failed',
        error: expect.objectContaining({
          message:
            'onDelivered returned a promise; it runs inside the commit that settles the entry and must be synchronous',
        }),
      })
    );
  });
});
