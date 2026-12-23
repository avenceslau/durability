import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Durability,
  DurabilityAlarms,
  DurabilityFanout,
  DurabilityScheduler,
  FanoutSettlementError,
  type DurabilityFanoutMessage,
} from '../index';
import type { StoredMessage } from './stored-message';
import type { FanoutTarget } from './index';
import { RoutingLoad } from '../routing/load';
import { RoutingClient } from '../routing/client';
import { durabilityMemoMigrations } from '../memoize/migrations';
import { migrateCapability } from '../shared/migrations';
import { serialize } from '../shared/serialization';
import { contextFor, FakeStorage } from '../test-fakes';

/** A destination is just a write function; this one records what it received. */
class Sink<Body = string> {
  readonly entries = new Map<string, StoredMessage<Body>>();
  fail = false;

  readonly write = async (entry: StoredMessage<Body>): Promise<void> => {
    if (this.fail) {
      throw new Error('sink unavailable');
    }

    this.entries.set(entry.id, entry);
  };

  remove(id: string): void {
    this.entries.delete(id);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('fanout', () => {
  const fixture = <Body = string>(
    targets: Record<string, FanoutTarget<Body>>,
    sink = new Sink<Body>()
  ) => {
    const storage = new FakeStorage();
    const routing = new RoutingLoad();

    const config = {
      // Each fanout built from the config is a new object instance.
      get context() {
        return contextFor(storage);
      },
      targets,
      routing,
      dlq: sink.write,
      retries: { maxAttempts: 2, delay: () => 1_000 },
    };

    return {
      storage,
      routing,
      sink,
      config,
      fanout: new DurabilityFanout(config),
    };
  };

  it('returns durable acceptance and load, with independent per-target outcomes', async () => {
    const a = vi.fn(async (messages: DurabilityFanoutMessage<string>[]) => {
      await Promise.all(messages.map((m) => m.ack()));
    });

    const b = vi.fn(async () => undefined);

    const { fanout, sink } = fixture({
      a: { deliver: a },
      b: { deliver: b },
    });

    const result = await fanout.enqueue([
      { id: 'one', body: '1' },
      { id: 'two', body: '2' },
    ]);

    expect(result).toMatchObject({
      success: true,
      value: ['one', 'two'],
      load: { inbound: { completed: 1 }, outbound: { pendingDeliveries: 4 } },
    });
    await fanout.alarm();
    expect((await fanout.load()).outbound.pendingDeliveries).toBe(2);
    vi.advanceTimersByTime(1_000);
    await fanout.alarm();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
    expect(
      [...sink.entries.values()].map((entry) => [
        entry.messageId,
        entry.target,
        entry.attempts,
      ])
    ).toEqual([
      ['one', 'b', 2],
      ['two', 'b', 2],
    ]);
    expect((await fanout.load()).outbound.pendingDeliveries).toBe(0);
  });

  it('deduplicates against the original recipients while siblings remain pending', async () => {
    const delivered: string[] = [];

    const { fanout, config } = fixture({
      fast: {
        deliver: async (messages) => {
          delivered.push(...messages.map((m) => m.id));
          await Promise.all(messages.map((m) => m.ack()));
        },
      },
      slow: { deliver: async () => undefined },
    });

    await fanout.enqueue({ id: 'same', body: 'payload' });
    await fanout.alarm();
    const recreated = new DurabilityFanout(config);
    await expect(
      recreated.enqueue({ id: 'same', body: 'payload' })
    ).resolves.toMatchObject({ success: true });
    await expect(
      recreated.enqueue({ id: 'same', body: 'payload' }, { targets: ['slow'] })
    ).resolves.toMatchObject({ success: false });
    await recreated.alarm();
    expect(delivered).toEqual(['same']);
    expect((await recreated.load()).outbound.pendingDeliveries).toBe(1);
  });

  it('rolls back every message when a later item conflicts', async () => {
    const deliver = vi.fn(async () => undefined);
    const { fanout } = fixture({ one: { deliver } });
    await fanout.enqueue({ id: 'existing', body: 'original' });
    await fanout.alarm();

    const result = await fanout.enqueue([
      { id: 'new', body: 'first' },
      { id: 'existing', body: 'different' },
    ]);

    expect(result).toMatchObject({
      success: false,
      error: { name: 'FanoutEnqueueError' },
    });
    expect(result.load.outbound.pendingDeliveries).toBe(1);
    await expect(
      fanout.enqueue({ body: 'x' }, { targets: ['missing'] })
    ).resolves.toMatchObject({ success: false });
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it.each(['default', 'library'])(
    'retains removed targets without delivering old messages to new ones on %s',
    async (channel) => {
      const storage = new FakeStorage();

      const fanout = new DurabilityFanout({
        context: contextFor(storage),
        channel,
        targets: {
          removed: {
            deliver: async () => undefined,
          },
        },
        retries: { maxAttempts: 2, delay: () => 1_000 },
      });

      await fanout.enqueue({ id: 'old', body: 'x' });
      await fanout.alarm();
      // Discard the evicted instance's timers while preserving simulated time.
      const now = Date.now();
      vi.clearAllTimers();
      vi.setSystemTime(now);
      const added = vi.fn(async () => undefined);

      const recreated = new DurabilityFanout({
        context: contextFor(storage),
        channel,
        targets: {
          added: {
            deliver: added,
          },
        },
      });

      const reported = vi
        .spyOn(console, 'error')
        .mockImplementation(() => undefined);

      vi.advanceTimersByTime(1_000);
      await recreated.alarm();
      expect(added).not.toHaveBeenCalled();
      expect((await recreated.load()).outbound.pendingDeliveries).toBe(1);
      expect(reported).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'durability.fanout.target_missing',
          target: 'removed',
        })
      );
      expect(
        storage.sql
          .exec(
            'SELECT channel, next_attempt_at FROM durability_fanout_deliveries'
          )
          .toArray()
      ).toEqual([{ channel, next_attempt_at: Date.now() + 60_000 }]);
    }
  );

  it('lets a healthy target complete while another target is still awaiting a consumer', async () => {
    let finish!: () => void;

    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });

    const healthy = vi.fn(
      async (messages: DurabilityFanoutMessage<string>[]) => {
        await Promise.all(messages.map((m) => m.ack()));
      }
    );

    const { fanout } = fixture({
      slow: { deliver: () => gate },
      healthy: { deliver: healthy },
    });

    await fanout.enqueue({ body: 'x' });
    await vi.waitFor(() => expect(healthy).toHaveBeenCalledOnce());
    await vi.waitFor(async () =>
      expect((await fanout.load()).outbound.pendingDeliveries).toBe(1)
    );
    expect((await fanout.load()).outbound.inFlight).toBe(1);
    finish();
    await fanout.alarm();
  });

  it('uses storage as an ordinary target and retries writes before acknowledging', async () => {
    const write = vi.fn(async (_message: StoredMessage<string>) => {
      if (write.mock.calls.length === 1) {
        throw new Error('storage failed');
      }
    });

    const { fanout } = fixture({ archive: { storage: write } });
    await fanout.enqueue({ id: 'stored', body: 'x' });
    await fanout.alarm();
    expect((await fanout.load()).outbound.pendingDeliveries).toBe(1);
    vi.advanceTimersByTime(1_000);
    await fanout.alarm();
    expect(write).toHaveBeenCalledTimes(2);
    // The delivery identity is stable, so an idempotent destination keyed by
    // it collapses the retry; only the attempt bookkeeping advances.
    const [first, second] = write.mock.calls.map(([message]) => message);
    expect(second?.id).toBe(first?.id);
    expect([first?.attempts, second?.attempts]).toEqual([1, 2]);
    expect((await fanout.load()).outbound.pendingDeliveries).toBe(0);
  });

  it('keeps explicit dead-letter intent and target across an outage and restart', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const sink = new Sink();
    sink.fail = true;

    const deliver = vi.fn(
      async (messages: DurabilityFanoutMessage<string>[]) => {
        await Promise.all(messages.map((m) => m.deadLetter()));
      }
    );

    const { fanout, config } = fixture({ destination: { deliver } }, sink);
    await fanout.enqueue({ id: 'bad', body: 'bad' });
    await fanout.alarm();
    expect((await fanout.load()).outbound.pendingDeliveries).toBe(1);
    sink.fail = false;
    const recovered = new DurabilityFanout(config);
    vi.advanceTimersByTime(60_000);
    await recovered.alarm();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect([...sink.entries.values()]).toEqual([
      expect.objectContaining({
        messageId: 'bad',
        target: 'destination',
        failure: { reason: 'explicit', error: null },
        attempts: 1,
      }),
    ]);
    expect((await recovered.load()).outbound.pendingDeliveries).toBe(0);
  });

  it('recovers an interrupted last attempt and replays only the pending DLQ write', async () => {
    const deliver = vi.fn(() => new Promise<void>(() => undefined));
    const { config } = fixture({ consumer: { deliver } });
    const writes: StoredMessage<string>[] = [];

    const restart = () =>
      new DurabilityFanout({
        ...config,
        attemptTimeoutMs: 25,
        retries: { maxAttempts: 1 },
        dlq: async (entry) => {
          writes.push(entry);

          if (writes.length === 1) {
            await new Promise<void>(() => undefined);
          }
        },
      });

    const start = Date.now();
    await restart().enqueue({ id: 'job', body: 'old' });
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledOnce();
    vi.clearAllTimers();
    vi.setSystemTime(start + 25);

    const recovering = restart();
    void recovering.alarm();
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      messageId: 'job',
      attempts: 1,
      failure: { reason: 'exhausted' },
    });
    vi.clearAllTimers();
    vi.setSystemTime(start + 25 + 60_000);

    const recovered = restart();
    await recovered.alarm();
    expect(deliver).toHaveBeenCalledOnce();
    expect(writes).toEqual([writes[0], writes[0]]);
    expect((await recovered.load()).outbound.pendingDeliveries).toBe(0);
  });

  it('redrives only the failed target through routing with a fresh attempt budget', async () => {
    const seen: Array<[string, number]> = [];
    let recover = false;

    const targets = {
      a: {
        deliver: async (messages) => {
          seen.push(...messages.map((m): [string, number] => ['a', m.attempt]));
          await Promise.all(messages.map((m) => m.ack()));
        },
      },
      b: {
        deliver: async (messages) => {
          seen.push(...messages.map((m): [string, number] => ['b', m.attempt]));

          if (recover) {
            await Promise.all(messages.map((m) => m.ack()));
          }
        },
      },
    } satisfies Record<string, FanoutTarget<string>>;

    const { fanout, sink } = fixture(targets);
    await fanout.enqueue({ id: 'redrive', body: 'x' });
    await fanout.alarm();
    vi.advanceTimersByTime(1_000);
    await fanout.alarm();
    const entry = [...sink.entries.values()][0]!;
    const other = fixture(targets);
    const sharding = vi.fn(() => 'different-shard');

    const router = new RoutingClient({
      sharding,
      invoke: async (_address, message: StoredMessage<string>) =>
        other.fanout.enqueue(
          {
            id: message.messageId,
            body: message.body,
            deduplicationKey: message.id,
          },
          { targets: [message.target] }
        ),
    });

    recover = true;
    const accepted = await router.push(entry);

    if (accepted.success) {
      sink.remove(entry.id);
    }

    await other.fanout.alarm();
    expect(sharding).toHaveBeenCalledOnce();
    expect(seen).toEqual([
      ['a', 1],
      ['b', 1],
      ['b', 2],
      ['b', 1],
    ]);
    expect(sink.entries.size).toBe(0);
  });

  it('supports retry(10), throws on duplicate settlement, and invalidates late capabilities', async () => {
    const captured: DurabilityFanoutMessage<string>[] = [];

    const { fanout, storage } = fixture({
      one: {
        deliver: async (messages) => {
          captured.push(...messages);
          await Promise.all(messages.map((m) => m.retry(10)));
        },
      },
    });

    await fanout.enqueue({ id: 'one', body: 'x' });
    await fanout.alarm();
    await expect(captured[0]!.ack()).rejects.toBeInstanceOf(
      FanoutSettlementError
    );
    expect(storage.alarmAt).toBe(Date.now() + 15_000);
    await vi.advanceTimersByTimeAsync(9);
    expect(captured).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(captured).toHaveLength(2));
  });

  it('prioritizes unseen messages over immediately due retries', async () => {
    const seen: string[] = [];

    const { config } = fixture({
      one: {
        deliver: async (messages) => {
          seen.push(...messages.map((m) => `${m.id}:${m.attempt}`));
          await Promise.all(
            messages.map((m) => (m.id === 'a' ? m.retry(0) : m.ack()))
          );
        },
      },
    });

    const fanout = new DurabilityFanout({ ...config, maxBatchSize: 1 });
    await fanout.enqueue([
      { id: 'a', body: 'a' },
      { id: 'b', body: 'b' },
    ]);
    await fanout.alarm();
    await fanout.alarm();
    await fanout.alarm();
    expect(seen).toEqual(['a:1', 'b:1', 'a:2']);
  });

  it('bounds a timed-out batch, reports its duration, and rejects late settlement', async () => {
    const captured: DurabilityFanoutMessage<string>[] = [];

    const { config } = fixture({
      slow: {
        deliver: (messages) => {
          captured.push(...messages);

          return new Promise(() => undefined);
        },
      },
    });

    const fanout = new DurabilityFanout({ ...config, attemptTimeoutMs: 25 });
    await fanout.enqueue({ body: 'slow' });
    const running = fanout.alarm();
    await vi.advanceTimersByTimeAsync(25);
    await running;
    await expect(captured[0]!.ack()).rejects.toBeInstanceOf(
      FanoutSettlementError
    );
    expect((await fanout.load()).outbound).toEqual({
      completed: 1,
      inFlight: 0,
      averageProcessingMs: 25,
      pendingDeliveries: 1,
    });
  });

  it('awaits a started ack even when the consumer throws afterwards', async () => {
    const { storage, config } = fixture({
      target: { deliver: async () => undefined },
    });

    const transact = storage.transaction.bind(storage);

    const fanout = new DurabilityFanout({
      ...config,
      targets: {
        target: {
          deliver: async (messages) => {
            vi.spyOn(storage, 'transaction').mockImplementationOnce(
              async (callback) => {
                await new Promise((resolve) => setTimeout(resolve, 20));

                return transact(callback);
              }
            );
            void messages[0]!.ack();
            throw new Error('later message failed');
          },
        },
      },
    });

    await fanout.enqueue([
      { id: 'a', body: 'a' },
      { id: 'b', body: 'b' },
    ]);
    const running = fanout.alarm();
    await vi.advanceTimersByTimeAsync(19);
    expect((await fanout.load()).outbound.inFlight).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await running;
    expect((await fanout.load()).outbound).toMatchObject({
      inFlight: 0,
      pendingDeliveries: 1,
      averageProcessingMs: 20,
    });
  });

  it('does not fail fast while a sibling storage write is still completing', async () => {
    const { config } = fixture({
      target: { deliver: async () => undefined },
    });

    const fanout = new DurabilityFanout({
      ...config,
      targets: {
        archive: {
          storage: async (message) => {
            if (message.messageId === 'bad') {
              throw new Error('write failed');
            }

            await new Promise((resolve) => setTimeout(resolve, 20));
          },
        },
      },
    });

    await fanout.enqueue([
      { id: 'slow', body: 'slow' },
      { id: 'bad', body: 'bad' },
    ]);
    const running = fanout.alarm();
    await vi.advanceTimersByTimeAsync(19);
    expect((await fanout.load()).outbound.inFlight).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await running;
    expect((await fanout.load()).outbound).toMatchObject({
      pendingDeliveries: 1,
      averageProcessingMs: 20,
    });
  });

  it('uses the same number of transactions to store one message and ten', async () => {
    const transactionsToStore = async (messageCount: number) => {
      const write = vi.fn(async (message: StoredMessage<string>) => {
        await new Promise((resolve) =>
          setTimeout(resolve, Number(message.messageId))
        );
      });

      const { fanout, storage } = fixture({ archive: { storage: write } });
      const transactions = vi.spyOn(storage, 'transaction');

      await fanout.enqueue(
        Array.from({ length: messageCount }, (_, index) => ({
          id: String(index + 1),
          body: 'x',
        }))
      );
      await vi.advanceTimersByTimeAsync(messageCount);
      await vi.waitFor(async () =>
        expect((await fanout.load()).outbound.pendingDeliveries).toBe(0)
      );
      expect(write).toHaveBeenCalledTimes(messageCount);

      return transactions.mock.calls.length;
    };

    expect(await transactionsToStore(10)).toBe(await transactionsToStore(1));
  });

  it('timeoutBeforeAckAcknowledgesCompletedWritesOnce', async () => {
    const write = vi.fn(async (message: StoredMessage<string>) => {
      if (message.messageId === 'hung' && write.mock.calls.length === 1) {
        return new Promise<void>(() => undefined);
      }

      return undefined;
    });

    const { config } = fixture({ archive: { storage: write } });
    const fanout = new DurabilityFanout({ ...config, attemptTimeoutMs: 25 });

    await fanout.enqueue([
      { id: 'hung', body: 'hung' },
      { id: 'fast', body: 'fast' },
    ]);
    const running = fanout.alarm();
    await vi.advanceTimersByTimeAsync(25);
    await running;
    expect((await fanout.load()).outbound.pendingDeliveries).toBe(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await fanout.alarm();
    expect(write.mock.calls.map(([message]) => message.messageId)).toEqual([
      'hung',
      'fast',
      'hung',
    ]);
    expect((await fanout.load()).outbound.pendingDeliveries).toBe(0);
  });

  it('does not auto-ack a late return during the first timeout handoff', async () => {
    const handoffs: string[] = [];

    const fanout = new DurabilityFanout({
      context: contextFor(new FakeStorage()),
      attemptTimeoutMs: 25,
      retries: { maxAttempts: 1 },
      targets: {
        consumer: {
          ackOnReturn: true,
          deliver: () => new Promise((resolve) => setTimeout(resolve, 30)),
        },
      },
      dlq: async (entry) => {
        handoffs.push(entry.messageId);
        await new Promise((resolve) => setTimeout(resolve, 10));
      },
    });

    await fanout.enqueue([
      { id: 'first', body: 'a' },
      { id: 'second', body: 'b' },
    ]);
    const running = fanout.alarm();
    await vi.advanceTimersByTimeAsync(25);
    expect(handoffs).toEqual(['first']);
    await vi.advanceTimersByTimeAsync(20);
    await running;
    expect(handoffs).toEqual(['first', 'second']);
    expect((await fanout.load()).outbound.pendingDeliveries).toBe(0);
  });

  it.each([false, true])(
    'retains each storage failure on exhaustion (hung sibling: %s)',
    async (hung) => {
      const { config, sink } = fixture({
        archive: {
          storage: async ({ messageId }) => {
            if (messageId === 'hung') {
              return new Promise<void>(() => undefined);
            }

            throw new Error(messageId);
          },
        },
      });

      const fanout = new DurabilityFanout({
        ...config,
        attemptTimeoutMs: 25,
        retries: { maxAttempts: 1 },
      });

      const ids = hung ? ['one', 'two', 'hung'] : ['one', 'two'];
      await fanout.enqueue(ids.map((id) => ({ id, body: id })));
      const running = fanout.alarm();
      await vi.advanceTimersByTimeAsync(25);
      await running;
      expect(
        [...sink.entries.values()].map((entry) => entry.failure?.error)
      ).toEqual([
        { name: 'Error', message: 'one' },
        { name: 'Error', message: 'two' },
        ...(hung
          ? [
              {
                name: 'FanoutTimeoutError',
                message: 'Fanout delivery timed out after 25ms',
              },
            ]
          : []),
      ]);
    }
  );

  it('ignores a storage completion after reclaim and renews identity on key reuse', async () => {
    const writes: StoredMessage<string>[] = [];
    const complete: Array<() => void> = [];

    const { config } = fixture({
      archive: {
        storage: (entry) => {
          writes.push(entry);

          if (entry.body === 'new') {
            return Promise.resolve();
          }

          return new Promise<void>((resolve) => {
            complete.push(resolve);
          });
        },
      },
    });

    const fanout = new DurabilityFanout({ ...config, attemptTimeoutMs: 25 });
    await fanout.enqueue({ id: 'same', body: 'old' });
    await vi.advanceTimersByTimeAsync(1_025);
    const running = fanout.alarm();
    await vi.advanceTimersByTimeAsync(0);
    expect(writes.map((entry) => entry.attempts)).toEqual([1, 2]);
    complete[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect((await fanout.load()).outbound.pendingDeliveries).toBe(1);
    complete[1]!();
    await running;

    await expect(
      fanout.enqueue({ id: 'same', body: 'new' })
    ).resolves.toMatchObject({ success: true });
    await fanout.alarm();
    expect(writes[1]?.id).toBe(writes[0]?.id);
    expect(writes[2]?.id).not.toBe(writes[0]?.id);
    expect(writes[2]?.body).toBe('new');
  });

  it('timeoutDuringAckRetainsOriginalClaimDeadline', async () => {
    const { storage, config } = fixture({
      archive: { storage: async () => undefined },
    });

    const write = vi.fn(async () => {
      vi.spyOn(storage, 'transaction').mockImplementationOnce(
        () => new Promise<never>(() => undefined)
      );
    });

    const attemptTimeoutMs = 25;

    const fanout = new DurabilityFanout({
      ...config,
      targets: { archive: { storage: write } },
      attemptTimeoutMs,
    });

    const deadline = Date.now() + attemptTimeoutMs;
    await fanout.enqueue({ id: 'waiting', body: 'stored' });
    const running = fanout.alarm();
    await vi.advanceTimersByTimeAsync(attemptTimeoutMs);
    await running;

    expect(write).toHaveBeenCalledOnce();
    expect(
      storage.sql
        .exec(
          'SELECT attempt, next_attempt_at FROM durability_fanout_deliveries'
        )
        .one()
    ).toMatchObject({
      attempt: 1,
      next_attempt_at: deadline,
    });
  });

  it('ends the pass at the attempt deadline while a storage acknowledgement is still pending', async () => {
    const { storage, config } = fixture({
      archive: { storage: async () => undefined },
    });

    const transact = storage.transaction.bind(storage);

    const write = vi.fn(async (_message: StoredMessage<string>) => {
      vi.spyOn(storage, 'transaction').mockImplementationOnce(
        async (callback) => {
          await transact(callback);

          return new Promise<never>(() => undefined);
        }
      );
    });

    const fanout = new DurabilityFanout({
      ...config,
      targets: { archive: { storage: write } },
      attemptTimeoutMs: 25,
    });

    await fanout.enqueue({ id: 'stored', body: 'stored' });
    const running = fanout.alarm();
    await vi.advanceTimersByTimeAsync(25);
    await running;

    expect(write).toHaveBeenCalledOnce();
  });

  it('does not represent uncertain storage failures as definite rejection', async () => {
    const { fanout, storage } = fixture({
      target: { deliver: async () => undefined },
    });

    vi.spyOn(storage, 'transaction').mockRejectedValueOnce(
      new Error('storage unavailable')
    );
    await expect(fanout.enqueue({ body: 'x' })).rejects.toThrow(
      'storage unavailable'
    );
    expect((await fanout.load()).inbound).toMatchObject({
      inFlight: 0,
      completed: 1,
    });
  });

  it('returns rejection before writing any unserializable batch', async () => {
    const deliver = vi.fn(async () => undefined);

    const { fanout } = fixture<string | (() => undefined)>({
      target: { deliver },
    });

    const invalid = {
      id: 'bad',
      body: () => undefined,
    };

    expect(
      await fanout.enqueue([{ id: 'good', body: 'good' }, invalid])
    ).toMatchObject({ success: false });
    expect((await fanout.load()).outbound.pendingDeliveries).toBe(0);
    expect(deliver).not.toHaveBeenCalled();
  });

  it('acks what an ackOnReturn consumer leaves unsettled and keeps explicit settlements', async () => {
    const seen: string[] = [];

    const { fanout } = fixture({
      one: {
        ackOnReturn: true,
        deliver: async (messages) => {
          seen.push(...messages.map((m) => `${m.id}:${m.attempt}`));
          const first = messages.find((m) => m.id === 'a');

          if (first?.attempt === 1) {
            await first.retry(10);
          }
        },
      },
    });

    await fanout.enqueue([
      { id: 'a', body: 'a' },
      { id: 'b', body: 'b' },
      { id: 'c', body: 'c' },
    ]);
    await fanout.alarm();
    await vi.waitFor(async () =>
      expect((await fanout.load()).outbound.pendingDeliveries).toBe(1)
    );

    await vi.advanceTimersByTimeAsync(10);
    await vi.waitFor(async () =>
      expect((await fanout.load()).outbound.pendingDeliveries).toBe(0)
    );
    expect(seen).toEqual(['a:1', 'b:1', 'c:1', 'a:2']);
  });

  it('does not ack an ackOnReturn batch whose consumer throws', async () => {
    const deliver = vi.fn(async () => {
      throw new Error('consumer failed');
    });

    const { fanout } = fixture({ one: { ackOnReturn: true, deliver } });
    await fanout.enqueue([
      { id: 'a', body: 'a' },
      { id: 'b', body: 'b' },
    ]);
    await fanout.alarm();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce());
    expect((await fanout.load()).outbound.pendingDeliveries).toBe(2);
  });

  it('never auto-acks a rejected storage write when JavaScript supplies ackOnReturn', async () => {
    const archive = {
      storage: async () => {
        throw new Error('archive unavailable');
      },
    };

    Object.assign(archive, { ackOnReturn: true });
    const { fanout, sink } = fixture({ archive });
    await fanout.enqueue({ id: 'job', body: 'payload' });
    await fanout.alarm();
    expect((await fanout.load()).outbound.pendingDeliveries).toBe(1);

    vi.advanceTimersByTime(1_000);
    await fanout.alarm();
    expect([...sink.entries.values()]).toMatchObject([
      {
        messageId: 'job',
        attempts: 2,
        failure: { error: { message: 'archive unavailable' } },
      },
    ]);
  });

  it('holds first deliveries for batchDelayMs so nearby messages share one batch', async () => {
    vi.setSystemTime(1_800_000_000_001);
    const batches: string[][] = [];

    const { config } = fixture({
      one: {
        ackOnReturn: true,
        deliver: (messages) => {
          batches.push(messages.map((m) => m.id));
        },
      },
    });

    const fanout = new DurabilityFanout({ ...config, batchDelayMs: 100 });

    await fanout.enqueue({ id: 'first', body: 'x' });
    await vi.advanceTimersByTimeAsync(40);
    await fanout.enqueue({ id: 'second', body: 'y' });
    await fanout.alarm();
    expect(batches).toEqual([]);

    await vi.advanceTimersByTimeAsync(60);
    await vi.waitFor(() => expect(batches).toEqual([['first', 'second']]));
  });

  it('rejects a negative or fractional batchDelayMs', () => {
    const { config } = fixture({ one: { deliver: () => undefined } });

    expect(() => new DurabilityFanout({ ...config, batchDelayMs: -1 })).toThrow(
      RangeError
    );
    expect(
      () => new DurabilityFanout({ ...config, batchDelayMs: 1.5 })
    ).toThrow(RangeError);
  });

  it('drops exhausted and dead-lettered deliveries when no DLQ is configured', async () => {
    const events: string[] = [];

    const { config } = fixture({
      one: {
        deliver: async (messages) => {
          await Promise.all(
            messages
              .filter((m) => m.id === 'rejected')
              .map((m) => m.deadLetter())
          );
        },
      },
    });

    const { dlq: _dlq, ...withoutDlq } = config;

    const fanout = new DurabilityFanout({
      ...withoutDlq,
      onLifecycleEvent: (event) => {
        if (event.type === 'terminal') {
          events.push(`${event.id}:${event.reason}`);
        }
      },
    });

    await fanout.enqueue([
      { id: 'rejected', body: 'x' },
      { id: 'exhausted', body: 'y' },
    ]);

    await fanout.alarm();
    vi.advanceTimersByTime(1_000);
    await fanout.alarm();
    await fanout.alarm();

    expect((await fanout.load()).outbound.pendingDeliveries).toBe(0);
    expect(events.sort()).toEqual([
      'exhausted:attempts_exhausted',
      'rejected:dead_lettered',
    ]);
  });

  it('reuses a delivery memoized result on retry and deletes it on ack', async () => {
    const lookups = vi.fn(async (id: string) => `resolved:${id}`);
    let failing = true;
    const delivered: string[] = [];

    const { fanout, storage } = fixture({
      consumer: {
        deliver: async (messages) => {
          await Promise.all(
            messages.map(async (message) => {
              const address = await message.memoize('address', () =>
                lookups(message.id)
              );

              if (failing) {
                await message.retry();

                return;
              }

              delivered.push(address);
              await message.ack();
            })
          );
        },
      },
    });

    const memoRows = () =>
      storage.sql
        .exec('SELECT owner, memo_key FROM durability_memos')
        .toArray();

    await fanout.enqueue({ id: 'm', body: 'x' });
    await fanout.alarm();
    expect(memoRows()).toEqual([
      { owner: 'durability_fanout_deliveries', memo_key: 'address' },
    ]);

    failing = false;
    vi.advanceTimersByTime(1_000);
    await fanout.alarm();

    expect(lookups).toHaveBeenCalledTimes(1);
    expect(delivered).toEqual(['resolved:m']);
    expect(memoRows()).toEqual([]);
  });

  it('deletes a delivery memoized results when it is dead-lettered', async () => {
    const { fanout, storage, sink } = fixture({
      consumer: {
        deliver: async (messages) => {
          await Promise.all(
            messages.map(async (message) => {
              await message.memoize('attempted', () => true);
              await message.deadLetter();
            })
          );
        },
      },
    });

    await fanout.enqueue({ id: 'm', body: 'x' });
    await fanout.alarm();

    expect(sink.entries.size).toBe(1);
    expect(
      storage.sql.exec('SELECT * FROM durability_memos').toArray()
    ).toEqual([]);
  });

  it('reports the same pending count from a fresh instance over the same storage', async () => {
    const { fanout, config } = fixture({
      slow: { deliver: async () => undefined },
    });

    await fanout.enqueue([
      { id: 'a', body: 'a' },
      { id: 'b', body: 'b' },
      { id: 'c', body: 'c' },
    ]);
    expect((await fanout.load()).outbound.pendingDeliveries).toBe(3);

    // Eviction: a new instance hydrates its count from the table, not from memory.
    const revived = new DurabilityFanout(config);
    expect((await revived.load()).outbound.pendingDeliveries).toBe(3);

    await revived.enqueue({ id: 'd', body: 'd' });
    expect((await revived.load()).outbound.pendingDeliveries).toBe(4);
  });

  it('claims each delivery and its deadline with one update', async () => {
    const storage = new FakeStorage();

    const deliver = vi.fn(
      (_messages: DurabilityFanoutMessage<string>[]) => undefined
    );

    const fanout = new DurabilityFanout<string>({
      context: contextFor(storage),
      targets: {
        one: {
          ackOnReturn: true,
          deliver,
        },
      },
    });

    const exec = vi.spyOn(storage.sql, 'exec');
    await fanout.enqueue([
      { id: 'first', body: 'a' },
      { id: 'second', body: 'b' },
    ]);
    await vi.waitFor(async () => {
      expect((await fanout.load()).outbound.pendingDeliveries).toBe(0);
    });

    const updates = exec.mock.calls
      .map(([query]) => query.replace(/\s+/g, ' ').trim())
      .filter((query) =>
        query.startsWith('UPDATE durability_fanout_deliveries SET')
      );

    expect(updates).toHaveLength(2);
    expect(
      updates.every((query) =>
        query.includes('attempt = attempt + 1, next_attempt_at = ?')
      )
    ).toBe(true);
    expect(
      deliver.mock.calls.flatMap(([messages]) =>
        messages.map((message) => message.attempt)
      )
    ).toEqual([1, 1]);
  });

  it('claims a whole batch in one transaction', async () => {
    const { fanout, storage } = fixture({
      one: { ackOnReturn: true, deliver: () => undefined },
    });

    const batch = Array.from({ length: 10 }, (_, i) => ({
      id: `m${i}`,
      body: 'x',
    }));

    await fanout.enqueue(batch);
    await vi.waitFor(async () =>
      expect((await fanout.load()).outbound.pendingDeliveries).toBe(0)
    );

    // Same again, counting transactions: a pass is claim + ack, not one claim per message.
    await fanout.enqueue(batch.map((m) => ({ ...m, id: `${m.id}-2` })));
    const transactions = vi.spyOn(storage, 'transaction');
    await fanout.alarm();
    await vi.waitFor(async () =>
      expect((await fanout.load()).outbound.pendingDeliveries).toBe(0)
    );

    expect(transactions.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it('batches failed retries in one transaction across retryable, exhausted and reclaimed deliveries', async () => {
    const storage = new FakeStorage();
    const deadLettered: string[] = [];
    const retryEvents: string[] = [];
    const maxAttempts = 2;

    const simulateLaterAttemptReclaimingDelivery = (deliveryId: string) => {
      storage.sql.exec(
        `UPDATE durability_fanout_deliveries
         SET attempt = ?, next_attempt_at = 9999999999999
         WHERE id = ?`,
        maxAttempts,
        deliveryId
      );
    };

    const fanout = new DurabilityFanout<string>({
      context: contextFor(storage),
      batchDelayMs: 50,
      maxBatchSize: 10,
      retries: { maxAttempts, delay: () => 5_000 },
      dlq: async (message) => {
        deadLettered.push(message.messageId);
      },
      onLifecycleEvent: (event) => {
        if (
          event.type === 'attempt_settled' &&
          event.outcome === 'retry_scheduled'
        ) {
          retryEvents.push(event.id);
        }
      },
      targets: {
        flaky: {
          deliver: () => {
            simulateLaterAttemptReclaimingDelivery(
              JSON.stringify(['reclaimed', 'flaky'])
            );

            throw new Error('downstream unavailable');
          },
        },
      },
    });

    await fanout.enqueue([
      { id: 'r0', body: 'x' },
      { id: 'r1', body: 'x' },
      { id: 'r2', body: 'x' },
      { id: 'reclaimed', body: 'x' },
      { id: 'exhausted', body: 'x' },
    ]);

    storage.sql.exec(
      `UPDATE durability_fanout_deliveries
       SET attempt = ?
       WHERE id = ?`,
      maxAttempts - 1,
      JSON.stringify(['exhausted', 'flaky'])
    );

    vi.advanceTimersByTime(50);
    const retryTime = Date.now() + 5_000;
    const transactions = vi.spyOn(storage, 'transaction');
    await fanout.alarm();

    const claimTransactions = 1;
    const batchedRetryTransactions = 1;
    const deadLetterMarkTransactions = 1;
    const deadLetterRemoveTransactions = 1;
    const alarmEndReconcileTransactions = 1;

    expect(transactions).toHaveBeenCalledTimes(
      claimTransactions +
        batchedRetryTransactions +
        deadLetterMarkTransactions +
        deadLetterRemoveTransactions +
        alarmEndReconcileTransactions
    );
    expect(deadLettered).toEqual(['exhausted']);
    expect(retryEvents.sort()).toEqual(['r0', 'r1', 'r2']);

    const rows = storage.sql
      .exec<{
        id: string;
        attempt: number;
        next_attempt_at: number;
        last_error: string | null;
      }>(
        `SELECT id, attempt, next_attempt_at, last_error
         FROM durability_fanout_deliveries
         ORDER BY id`
      )
      .toArray();

    expect(rows).toEqual([
      {
        id: JSON.stringify(['r0', 'flaky']),
        attempt: 1,
        next_attempt_at: retryTime,
        last_error: 'downstream unavailable',
      },
      {
        id: JSON.stringify(['r1', 'flaky']),
        attempt: 1,
        next_attempt_at: retryTime,
        last_error: 'downstream unavailable',
      },
      {
        id: JSON.stringify(['r2', 'flaky']),
        attempt: 1,
        next_attempt_at: retryTime,
        last_error: 'downstream unavailable',
      },
      {
        id: JSON.stringify(['reclaimed', 'flaky']),
        attempt: 2,
        next_attempt_at: 9_999_999_999_999,
        last_error: null,
      },
    ]);
  });

  it('batches failed storage-target retries in one transaction while keeping each message error', async () => {
    const storage = new FakeStorage();

    const fanout = new DurabilityFanout<string>({
      context: contextFor(storage),
      batchDelayMs: 50,
      maxBatchSize: 10,
      retries: { maxAttempts: 3, delay: () => 2_000 },
      targets: {
        archive: {
          storage: async (message) => {
            throw new Error(`write failed for ${message.messageId}`);
          },
        },
      },
    });

    await fanout.enqueue([
      { id: 's0', body: 'a' },
      { id: 's1', body: 'b' },
      { id: 's2', body: 'c' },
    ]);

    vi.advanceTimersByTime(50);
    const transactions = vi.spyOn(storage, 'transaction');
    await fanout.alarm();

    const claimTransactions = 1;
    const batchedRetryTransactions = 1;
    const alarmEndReconcileTransactions = 1;

    expect(transactions).toHaveBeenCalledTimes(
      claimTransactions +
        batchedRetryTransactions +
        alarmEndReconcileTransactions
    );

    const rows = storage.sql
      .exec<{ id: string; last_error: string | null }>(
        `SELECT id, last_error
         FROM durability_fanout_deliveries
         ORDER BY id`
      )
      .toArray();

    expect(rows).toEqual([
      {
        id: JSON.stringify(['s0', 'archive']),
        last_error: 'write failed for s0',
      },
      {
        id: JSON.stringify(['s1', 'archive']),
        last_error: 'write failed for s1',
      },
      {
        id: JSON.stringify(['s2', 'archive']),
        last_error: 'write failed for s2',
      },
    ]);
  });

  it('skips a stale exhausted delivery without aborting sibling dead-letter settlements', async () => {
    const storage = new FakeStorage();
    const deadLettered: string[] = [];

    const fanout = new DurabilityFanout<string>({
      context: contextFor(storage),
      batchDelayMs: 50,
      maxBatchSize: 10,
      retries: { maxAttempts: 1, delay: () => 5_000 },
      dlq: async (message) => {
        deadLettered.push(message.messageId);
      },
      targets: {
        flaky: {
          deliver: () => {
            // Remove the first exhausted delivery mid-batch to simulate a concurrent settlement.
            storage.sql.exec(
              `DELETE FROM durability_fanout_deliveries WHERE id = ?`,
              JSON.stringify(['stale-exhausted', 'flaky'])
            );

            throw new Error('downstream unavailable');
          },
        },
      },
    });

    await fanout.enqueue([
      { id: 'stale-exhausted', body: 'a' },
      { id: 'owned-exhausted', body: 'b' },
    ]);

    vi.advanceTimersByTime(50);
    await fanout.alarm();

    expect(deadLettered).toEqual(['owned-exhausted']);
    expect(
      storage.sql.exec('SELECT id FROM durability_fanout_deliveries').toArray()
    ).toEqual([]);
  });

  it('shares a physical alarm with existing operations and named alarms', async () => {
    const storage = new FakeStorage();

    const scheduler = new DurabilityScheduler({
      context: { storage },
    });

    const fanout = new DurabilityFanout<string>({
      scheduler,
      targets: {
        target: {
          deliver: async (messages) => {
            await Promise.all(messages.map((m) => m.ack()));
          },
        },
      },
    });

    const handler = vi.fn(async () => 'done');

    const operations = new Durability({
      scheduler,
      handlers: { work: handler },
    });

    const alarmHandler = vi.fn(async () => undefined);

    const alarms = new DurabilityAlarms({
      scheduler,
      handlers: { cleanup: alarmHandler },
    });

    await alarms.cleanup(Date.now() + 10);
    await fanout.enqueue({ body: 'message' });
    await operations.work({ id: 'work', payload: undefined });
    await scheduler.alarm();
    vi.advanceTimersByTime(10);
    await scheduler.alarm();
    expect(handler).toHaveBeenCalledOnce();
    expect(alarmHandler).toHaveBeenCalledOnce();
    expect((await fanout.load()).outbound.pendingDeliveries).toBe(0);
    expect(storage.alarmAt).toBeNull();
  });

  it('keeps the fanout instance as the dead-letter callback receiver', async () => {
    const dlq = vi.fn(async () => undefined);

    const fanout = new DurabilityFanout({
      context: contextFor(new FakeStorage()),
      targets: {
        consumer: {
          deliver: async ([message]) => {
            await message!.deadLetter();
          },
        },
      },
      dlq,
    });

    await fanout.enqueue({ body: 'message' });
    await fanout.alarm();

    expect(dlq.mock.contexts[0]).toBe(fanout);
  });
});

describe('fanout channels', () => {
  const beforeChannels = 'durability_0005_create_fanout';

  const libraryOwner = JSON.stringify([
    'durability_fanout_deliveries',
    'library',
  ]);

  // An evicted instance has no in-memory timers. Clearing them also resets the
  // fake clock, so the current time is restored.
  const evict = () => {
    const now = Date.now();
    vi.clearAllTimers();
    vi.setSystemTime(now);
  };

  const rowsByChannel = (storage: FakeStorage, table: string) =>
    storage.sql
      .exec(`SELECT channel, COUNT(*) AS count FROM ${table} GROUP BY channel`)
      .toArray();

  it('only looks up retries in channels with due deliveries', async () => {
    const storage = new FakeStorage();
    const scheduler = new DurabilityScheduler({ context: contextFor(storage) });
    const minuteMs = 60_000;
    const start = Date.now();
    const delivered: string[] = [];

    const createFanout = (channel: string, delayMs: number) =>
      new DurabilityFanout<string>({
        scheduler,
        channel,
        batchDelayMs: minuteMs,
        retries: { maxAttempts: 2, delay: () => delayMs },
        targets: {
          mail: {
            ackOnReturn: true,
            deliver: ([message]) => {
              if (message?.attempt === 1) {
                throw new Error('temporary outage');
              }

              delivered.push(channel);
            },
          },
        },
      });

    const early = createFanout('early', minuteMs);
    const late = createFanout('late', 2 * minuteMs);
    await early.enqueue({ id: 'same', body: 'early' });
    await late.enqueue({ id: 'same', body: 'late' });

    await scheduler.alarm();
    expect(delivered).toEqual([]);

    const exec = vi.spyOn(storage.sql, 'exec');
    vi.setSystemTime(start + minuteMs);
    await scheduler.alarm();

    const lookups = exec.mock.calls.filter(([query]) =>
      query.includes('AND attempt > 0')
    );

    expect(lookups).toHaveLength(1);
    expect(lookups[0]?.[1]).toBe('early');
    expect(delivered).toEqual(['early']);
    expect(storage.alarmAt).toBe(start + 2 * minuteMs);

    vi.setSystemTime(start + 2 * minuteMs);
    await scheduler.alarm();
    expect(delivered).toEqual(['early', 'late']);
    expect(storage.alarmAt).toBeNull();
  });

  it('delivers the same message ID and target in each channel under its own policy', async () => {
    const storage = new FakeStorage();
    const scheduler = new DurabilityScheduler({ context: contextFor(storage) });
    const appSink = new Sink();
    const librarySink = new Sink();
    const appAttempts: number[] = [];
    const libraryAttempts: number[] = [];

    const app = new DurabilityFanout<string>({
      scheduler,
      targets: {
        consumer: {
          deliver: (messages) => {
            appAttempts.push(...messages.map((m) => m.attempt));
          },
        },
      },
      retries: { maxAttempts: 1 },
      dlq: appSink.write,
    });

    const library = new DurabilityFanout<string>({
      scheduler,
      channel: 'library',
      targets: {
        consumer: {
          deliver: (messages) => {
            libraryAttempts.push(...messages.map((m) => m.attempt));
          },
        },
      },
      retries: { maxAttempts: 2, delay: () => 1_000 },
      dlq: librarySink.write,
    });

    await expect(app.enqueue({ id: 'm', body: 'app' })).resolves.toMatchObject({
      success: true,
    });
    await expect(
      library.enqueue({ id: 'm', body: 'library' })
    ).resolves.toMatchObject({ success: true });
    await scheduler.alarm();

    expect([...appSink.entries.values()]).toEqual([
      expect.objectContaining({
        messageId: 'm',
        target: 'consumer',
        body: 'app',
        attempts: 1,
      }),
    ]);
    expect(librarySink.entries.size).toBe(0);
    expect((await app.load()).outbound.pendingDeliveries).toBe(0);
    expect((await library.load()).outbound.pendingDeliveries).toBe(1);

    vi.advanceTimersByTime(1_000);
    await scheduler.alarm();

    expect(appAttempts).toEqual([1]);
    expect(libraryAttempts).toEqual([1, 2]);
    expect([...librarySink.entries.values()]).toEqual([
      expect.objectContaining({
        messageId: 'm',
        body: 'library',
        attempts: 2,
      }),
    ]);
    expect((await library.load()).outbound.pendingDeliveries).toBe(0);
  });

  it('keeps acks, memoized results, manifests, redrive, and load inside one channel', async () => {
    const storage = new FakeStorage();
    const scheduler = new DurabilityScheduler({ context: contextFor(storage) });
    const sink = new Sink();
    const saved: string[] = [];

    const consumer = (
      value: string,
      settle: 'ack' | 'retry'
    ): FanoutTarget<string> => ({
      deliver: async (messages) => {
        await Promise.all(
          messages.map(async (message) => {
            saved.push(
              await message.memoize('k', () => `${value}:${message.attempt}`)
            );
            await (settle === 'ack' ? message.ack() : message.retry());
          })
        );
      },
    });

    const app = new DurabilityFanout<string>({
      scheduler,
      targets: {
        consumer: consumer('app', 'ack'),
      },
    });

    const library = new DurabilityFanout<string>({
      scheduler,
      channel: 'library',
      targets: {
        consumer: consumer('library', 'retry'),
      },
      retries: { maxAttempts: 2, delay: () => 1_000 },
      dlq: sink.write,
    });

    await library.enqueue({ id: 'm', body: 'x' });
    await app.enqueue({ id: 'm', body: 'different payload' });
    await scheduler.alarm();

    expect(saved.sort()).toEqual(['app:1', 'library:1']);
    expect(
      storage.sql.exec('SELECT owner, key FROM durability_memos').toArray()
    ).toEqual([
      { owner: libraryOwner, key: JSON.stringify(['m', 'consumer']) },
    ]);
    expect(rowsByChannel(storage, 'durability_fanout_messages')).toEqual([
      { channel: 'library', count: 1 },
    ]);
    expect((await app.load()).outbound.pendingDeliveries).toBe(0);
    expect((await library.load()).outbound.pendingDeliveries).toBe(1);

    // The default channel reuses the key the library still holds, without conflict.
    await expect(
      app.enqueue({ id: 'm', body: 'again' })
    ).resolves.toMatchObject({ success: true });
    await scheduler.alarm();
    vi.advanceTimersByTime(1_000);
    await scheduler.alarm();
    expect(saved.sort()).toEqual(['app:1', 'app:1', 'library:1', 'library:1']);

    const entry = [...sink.entries.values()][0]!;
    expect(entry).toMatchObject({ messageId: 'm', target: 'consumer' });
    expect(
      storage.sql.exec('SELECT * FROM durability_memos').toArray()
    ).toEqual([]);

    await expect(
      app.enqueue({
        id: 'app',
        deduplicationKey: entry.id,
        body: 'app',
      })
    ).resolves.toMatchObject({ success: true });
    await expect(
      library.enqueue(
        {
          id: entry.messageId,
          body: entry.body,
          deduplicationKey: entry.id,
        },
        { targets: [entry.target] }
      )
    ).resolves.toMatchObject({
      success: true,
      load: {
        outbound: {
          pendingDeliveries: 1,
        },
      },
    });
    await scheduler.alarm();
    expect(saved.filter((value) => value === 'library:1')).toHaveLength(3);
    expect(
      storage.sql
        .exec(
          'SELECT channel, message_key, attempt FROM durability_fanout_deliveries'
        )
        .toArray()
    ).toEqual([
      {
        channel: 'library',
        message_key: entry.id,
        attempt: 1,
      },
    ]);
  });

  it('rejects a second fanout for the same channel on one scheduler', () => {
    const scheduler = new DurabilityScheduler({
      context: contextFor(new FakeStorage()),
    });

    const targets = {
      consumer: {
        deliver: () => undefined,
      },
    };

    expect(() => new DurabilityFanout({ scheduler, targets })).not.toThrow();
    expect(
      () =>
        new DurabilityFanout({
          scheduler,
          channel: 'library',
          targets,
        })
    ).not.toThrow();
    expect(() => new DurabilityFanout({ scheduler, targets })).toThrow(
      'DurabilityFanout for channel "default" is already attached to this scheduler'
    );
    expect(
      () =>
        new DurabilityFanout({
          scheduler,
          channel: 'library',
          targets,
        })
    ).toThrow(/channel "library" is already attached/);
    expect(
      () =>
        new DurabilityFanout({
          scheduler,
          channel: '',
          targets,
        })
    ).toThrow('DurabilityFanout channel must be a non-empty string');
  });

  it('postpones a channel nothing attached and delivers it once its fanout returns', async () => {
    const error = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    const storage = new FakeStorage();

    const retrying = new DurabilityFanout<string>({
      context: contextFor(storage),
      channel: 'library',
      targets: {
        consumer: {
          deliver: () => undefined,
        },
      },
      retries: { delay: () => 1_000 },
    });

    await retrying.enqueue({ id: 'm', body: 'x' });
    await retrying.alarm();
    evict();

    const appOnly = new DurabilityFanout<string>({
      context: contextFor(storage),
      targets: {
        consumer: {
          deliver: () => undefined,
        },
      },
    });

    vi.advanceTimersByTime(1_000);
    await appOnly.alarm();
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'durability.channel_missing',
        channel: 'library',
      })
    );
    expect(
      storage.sql
        .exec('SELECT next_attempt_at FROM durability_fanout_deliveries')
        .toArray()
    ).toEqual([{ next_attempt_at: Date.now() + 60_000 }]);
    expect((await appOnly.load()).outbound.pendingDeliveries).toBe(0);
    evict();

    const delivered: number[] = [];

    const returned = new DurabilityFanout<string>({
      context: contextFor(storage),
      channel: 'library',
      targets: {
        consumer: {
          deliver: async (messages) => {
            delivered.push(...messages.map((m) => m.attempt));
            await Promise.all(messages.map((m) => m.ack()));
          },
        },
      },
    });

    expect((await returned.load()).outbound.pendingDeliveries).toBe(1);
    vi.advanceTimersByTime(60_000);
    await returned.alarm();
    expect(delivered).toEqual([2]);
    expect((await returned.load()).outbound.pendingDeliveries).toBe(0);
  });

  it('moves legacy manifests, deliveries, and memoized results to the default channel', async () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    DurabilityFanout.migrate(context, beforeChannels);
    migrateCapability(
      storage,
      'memos',
      durabilityMemoMigrations,
      'durability_0012_create_memos'
    );
    const deliveryKey = JSON.stringify(['m', 'consumer']);
    storage.sql.exec(
      `INSERT INTO durability_fanout_messages
       (key, id, payload, targets, remaining, seq, created_at, generation_id)
       VALUES ('m', 'm', ?, '["consumer"]', 1, 0, 0, 'legacy')`,
      serialize('old')
    );
    storage.sql.exec(
      `INSERT INTO durability_fanout_deliveries
       (id, message_key, target_id, seq, status, phase, attempt,
        next_attempt_at, created_at, generation_id)
       VALUES (?, 'm', 'consumer', 0, 'pending', 'delivery', 1, 0, 0, 'legacy')`,
      deliveryKey
    );
    storage.sql.exec(
      `INSERT INTO durability_memos (owner, key, generation_id, memo_key, result)
       VALUES ('durability_fanout_deliveries', ?, 'legacy', 'k', ?)`,
      deliveryKey,
      serialize('saved before upgrade')
    );
    const received: unknown[] = [];

    const deliver =
      (channel: string) =>
      async (messages: DurabilityFanoutMessage<string>[]) => {
        for (const message of messages) {
          // eslint-disable-next-line no-await-in-loop
          const memo = await message.memoize('k', () => `${channel} fresh`);
          received.push({
            channel,
            id: message.id,
            deliveryId: message.deliveryId,
            body: message.body,
            attempt: message.attempt,
            memo,
          });
          // eslint-disable-next-line no-await-in-loop
          await message.ack();
        }
      };

    const scheduler = new DurabilityScheduler({ context });

    const app = new DurabilityFanout<string>({
      scheduler,
      targets: {
        consumer: {
          deliver: deliver('default'),
        },
      },
    });

    const library = new DurabilityFanout<string>({
      scheduler,
      channel: 'library',
      targets: {
        consumer: {
          deliver: deliver('library'),
        },
      },
    });

    expect((await app.load()).outbound.pendingDeliveries).toBe(1);
    expect((await library.load()).outbound.pendingDeliveries).toBe(0);
    await expect(app.enqueue({ id: 'm', body: 'new' })).resolves.toMatchObject({
      success: false,
    });
    await library.enqueue({ id: 'm', body: 'new' });
    await scheduler.alarm();

    expect(received).toContainEqual({
      channel: 'default',
      id: 'm',
      deliveryId: JSON.stringify(['legacy', 'consumer']),
      body: 'old',
      attempt: 2,
      memo: 'saved before upgrade',
    });
    expect(received).toContainEqual(
      expect.objectContaining({
        channel: 'library',
        body: 'new',
        memo: 'library fresh',
      })
    );
    expect(
      storage.sql.exec('SELECT * FROM durability_fanout_deliveries').toArray()
    ).toEqual([]);
  });

  it('drops the delivery indexes no query reads from an existing database', () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);

    const indexes = () =>
      storage.sql
        .exec(
          `SELECT name FROM sqlite_master
           WHERE type = 'index' AND tbl_name = 'durability_fanout_deliveries'
             AND sql IS NOT NULL
           ORDER BY name`
        )
        .toArray()
        .map((row) => row['name']);

    DurabilityFanout.migrate(context, 'durability_0017_fanout_channels');
    expect(indexes()).toContain('durability_fanout_deliveries_pending_idx');
    expect(indexes()).toContain('durability_fanout_deliveries_created_idx');

    DurabilityFanout.migrate(context);
    expect(indexes()).toEqual([
      'durability_fanout_deliveries_first_attempt_idx',
      'durability_fanout_deliveries_next_attempt_idx',
    ]);

    DurabilityFanout.migrate(context, 'durability_0017_fanout_channels');
    expect(indexes()).toContain('durability_fanout_deliveries_pending_idx');
    expect(indexes()).toContain('durability_fanout_deliveries_created_idx');
  });

  it('uses the first-attempt and next-attempt indexes for due work and earliest pending', () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);

    DurabilityFanout.migrate(context);

    const plan = (query: string, ...bindings: SqlStorageValue[]) =>
      storage.sql
        .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...bindings)
        .toArray()
        .map((row) => row.detail);

    const firstPlan = plan(
      `SELECT * FROM durability_fanout_deliveries
       WHERE channel = ? AND target_id = ? AND phase = 'delivery'
         AND status = 'pending' AND attempt = 0 AND next_attempt_at <= ?
       ORDER BY seq ASC
       LIMIT ?`,
      'default',
      'consumer',
      Date.now(),
      10
    );

    expect(firstPlan.join('\n')).toContain(
      'USING INDEX durability_fanout_deliveries_first_attempt_idx'
    );
    expect(firstPlan.join('\n')).not.toContain('TEMP B-TREE');

    const retryPlan = plan(
      `SELECT * FROM durability_fanout_deliveries
       WHERE +channel = ? AND target_id = ? AND status = 'pending'
         AND attempt > 0 AND next_attempt_at <= ?
       ORDER BY seq ASC
       LIMIT ?`,
      'default',
      'consumer',
      Date.now(),
      10
    );

    expect(retryPlan.join('\n')).toContain(
      'USING INDEX durability_fanout_deliveries_next_attempt_idx'
    );

    const earliestPlan = plan(
      `SELECT id AS pk, next_attempt_at, channel
       FROM durability_fanout_deliveries
       WHERE status = 'pending'
       ORDER BY next_attempt_at ASC
       LIMIT ?`,
      1
    );

    expect(earliestPlan.join('\n')).toContain(
      'USING INDEX durability_fanout_deliveries_next_attempt_idx'
    );
    expect(earliestPlan.join('\n')).not.toContain('TEMP B-TREE');
  });

  it('delivers first attempts in sequence order before due retries', async () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    const seen: string[][] = [];
    let shouldFailFirst = true;

    const fanout = new DurabilityFanout<string>({
      context,
      batchDelayMs: 60_000,
      maxBatchSize: 3,
      retries: { maxAttempts: 3, delay: () => 0 },
      targets: {
        consumer: {
          ackOnReturn: true,
          deliver: (messages) => {
            seen.push(messages.map((message) => message.id));

            if (shouldFailFirst) {
              shouldFailFirst = false;
              throw new Error('retry the first batch');
            }
          },
        },
      },
    });

    await fanout.enqueue([
      { id: 'r1', body: 'a' },
      { id: 'r2', body: 'b' },
    ]);

    vi.advanceTimersByTime(60_000);
    await fanout.alarm();
    expect(seen).toEqual([['r1', 'r2']]);

    await fanout.enqueue([
      { id: 'f1', body: 'c' },
      { id: 'f2', body: 'd' },
    ]);

    vi.advanceTimersByTime(60_000);
    await fanout.alarm();
    await fanout.alarm();

    expect(seen).toEqual([['r1', 'r2'], ['f1', 'f2', 'r1'], ['r2']]);
  });

  it('migrates fanout delivery indexes up and down with retries, dead letters and named channels', async () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    const scheduler = new DurabilityScheduler({ context });
    const previousMigration = 'durability_0032_fanout_deliveries_without_rowid';

    const indexes = () =>
      storage.sql
        .exec(
          `SELECT name FROM sqlite_master
           WHERE type = 'index' AND tbl_name = 'durability_fanout_deliveries'
             AND sql IS NOT NULL
           ORDER BY name`
        )
        .toArray()
        .map((row) => row['name']);

    const snapshot = () =>
      storage.sql
        .exec(
          `SELECT channel, id, phase, attempt, next_attempt_at
           FROM durability_fanout_deliveries
           ORDER BY channel, id`
        )
        .toArray();

    let shouldFailDlq = true;
    const dlqWritten: string[] = [];
    const delivered: string[] = [];

    const app = new DurabilityFanout<string>({
      scheduler,
      batchDelayMs: 60_000,
      retries: { maxAttempts: 2, delay: () => 10_000 },
      dlq: async (message) => {
        if (shouldFailDlq) {
          throw new Error('dlq unavailable');
        }

        dlqWritten.push(message.messageId);
      },
      targets: {
        consumer: {
          ackOnReturn: true,
          deliver: async (messages) => {
            let shouldRetry = false;

            for (const message of messages) {
              if (message.id === 'dlq-msg') {
                // eslint-disable-next-line no-await-in-loop
                await message.deadLetter();
                continue;
              }

              if (message.id === 'retry-msg' && message.attempt === 1) {
                shouldRetry = true;
                continue;
              }

              delivered.push(`default:${message.id}`);
            }

            if (shouldRetry) {
              throw new Error('transient');
            }
          },
        },
      },
    });

    const named = new DurabilityFanout<string>({
      scheduler,
      channel: 'billing',
      batchDelayMs: 60_000,
      targets: {
        consumer: {
          ackOnReturn: true,
          deliver: (messages) => {
            for (const message of messages) {
              delivered.push(`billing:${message.id}`);
            }
          },
        },
      },
    });

    await app.enqueue([
      { id: 'retry-msg', body: 'a' },
      { id: 'dlq-msg', body: 'b' },
    ]);
    await named.enqueue({ id: 'named-fresh', body: 'c' });

    vi.advanceTimersByTime(60_000);
    await app.alarm();

    await app.enqueue({ id: 'default-fresh', body: 'd' });

    const beforeRollback = snapshot();
    expect(beforeRollback).toEqual([
      expect.objectContaining({
        channel: 'default',
        id: JSON.stringify(['default-fresh', 'consumer']),
        phase: 'delivery',
        attempt: 0,
      }),
      expect.objectContaining({
        channel: 'default',
        id: JSON.stringify(['dlq-msg', 'consumer']),
        phase: 'dead_letter',
        attempt: 1,
      }),
      expect.objectContaining({
        channel: 'default',
        id: JSON.stringify(['retry-msg', 'consumer']),
        phase: 'delivery',
        attempt: 1,
      }),
    ]);

    await named.enqueue({ id: 'billing-fresh', body: 'e' });
    const withNamed = snapshot();
    expect(withNamed).toHaveLength(4);

    expect(
      DurabilityFanout.migrate(context, previousMigration).rolledBack
    ).toEqual(['durability_0039_fanout_fresh_index']);
    expect(indexes()).toEqual([
      'durability_fanout_deliveries_channel_pending_idx',
      'durability_fanout_deliveries_due_idx',
    ]);
    expect(snapshot()).toEqual(withNamed);

    expect(DurabilityFanout.migrate(context).applied).toEqual([
      'durability_0039_fanout_fresh_index',
    ]);
    expect(indexes()).toEqual([
      'durability_fanout_deliveries_first_attempt_idx',
      'durability_fanout_deliveries_next_attempt_idx',
    ]);
    expect(snapshot()).toEqual(withNamed);

    shouldFailDlq = false;
    vi.advanceTimersByTime(60_000);
    await app.alarm();
    expect(dlqWritten).toEqual(['dlq-msg']);
    expect(delivered).toContain('default:default-fresh');
    expect(delivered).toContain('default:retry-msg');
    expect(delivered).toContain('billing:billing-fresh');
    expect(snapshot()).toEqual([]);
  });

  it('keeps pending deliveries when deliveries move to a table without rowids and back', async () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    const withRowids = 'durability_0031_fanout_drop_unused_indexes';

    const deliveriesSchema = () =>
      String(
        storage.sql
          .exec(
            `SELECT sql FROM sqlite_master
             WHERE type = 'table' AND name = 'durability_fanout_deliveries'`
          )
          .one()['sql']
      );

    const pendingIds = () =>
      storage.sql
        .exec('SELECT id FROM durability_fanout_deliveries ORDER BY id')
        .toArray();

    const received: string[] = [];

    const fanout = new DurabilityFanout<string>({
      context,
      batchDelayMs: 60_000,
      targets: {
        consumer: {
          ackOnReturn: true,
          deliver: (messages) => {
            received.push(...messages.map((message) => message.id));
          },
        },
      },
    });

    expect(deliveriesSchema()).toContain('WITHOUT ROWID');
    await fanout.enqueue({ id: 'kept', body: 'x' });

    DurabilityFanout.migrate(context, withRowids);
    expect(deliveriesSchema()).not.toContain('WITHOUT ROWID');
    expect(pendingIds()).toEqual([
      { id: JSON.stringify(['kept', 'consumer']) },
    ]);

    DurabilityFanout.migrate(context);
    expect(deliveriesSchema()).toContain('WITHOUT ROWID');
    expect(pendingIds()).toEqual([
      { id: JSON.stringify(['kept', 'consumer']) },
    ]);

    vi.advanceTimersByTime(60_000);
    await fanout.alarm();
    expect(received).toEqual(['kept']);
    expect(pendingIds()).toEqual([]);
  });

  it('refuses to downgrade while a named channel holds records', async () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    const scheduler = new DurabilityScheduler({ context });

    const targets = {
      consumer: {
        deliver: () => undefined,
      },
    };

    const app = new DurabilityFanout<string>({
      scheduler,
      targets,
      batchDelayMs: 60_000,
    });

    const library = new DurabilityFanout<string>({
      scheduler,
      channel: 'library',
      targets,
      batchDelayMs: 60_000,
    });

    await app.enqueue({ id: 'kept', body: 'x' });
    await library.enqueue({ id: 'blocking', body: 'x' });

    expect(() => DurabilityFanout.migrate(context, beforeChannels)).toThrow(
      /cannot_downgrade_nondefault_channels/
    );
    expect(rowsByChannel(storage, 'durability_fanout_messages')).toEqual([
      { channel: 'default', count: 1 },
      { channel: 'library', count: 1 },
    ]);
    expect(rowsByChannel(storage, 'durability_fanout_deliveries')).toEqual([
      { channel: 'default', count: 1 },
      { channel: 'library', count: 1 },
    ]);

    storage.sql.exec(
      "DELETE FROM durability_fanout_deliveries WHERE channel = 'library'"
    );
    expect(() => DurabilityFanout.migrate(context, beforeChannels)).toThrow(
      /cannot_downgrade_nondefault_channels/
    );
    storage.sql.exec(
      "DELETE FROM durability_fanout_messages WHERE channel = 'library'"
    );
    expect(
      DurabilityFanout.migrate(context, beforeChannels).rolledBack
    ).toEqual([
      'durability_0039_fanout_fresh_index',
      'durability_0032_fanout_deliveries_without_rowid',
      'durability_0031_fanout_drop_unused_indexes',
      'durability_0017_fanout_channels',
    ]);
    expect(
      storage.sql.exec('SELECT key FROM durability_fanout_messages').toArray()
    ).toEqual([{ key: 'kept' }]);
    expect(
      storage.sql.exec('SELECT id FROM durability_fanout_deliveries').toArray()
    ).toEqual([{ id: JSON.stringify(['kept', 'consumer']) }]);
  });
});
