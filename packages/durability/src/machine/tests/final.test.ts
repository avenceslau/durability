import { createCallbackLogic, createMachine, setup } from 'xstate';
import { describe, expect, it, vi } from 'vitest';
import { DurabilityDestroyedError } from '../../shared/errors';
import { DurabilityOutbox } from '../../outbox/index';
import { DurabilityScheduler } from '../../scheduler/index';
import { contextFor, FakeStorage } from '../../test-fakes';
import { DurabilityMachine, type DurabilityMachineConfig } from '../public';
import {
  advance,
  deferred,
  evict,
  flush,
  useFakeClockInEachTest,
} from './support';

useFakeClockInEachTest();

const ticketMachine = setup({
  actions: {
    notify: (_resolution: string): void => undefined,
  },
}).createMachine({
  id: 'ticket',
  initial: 'open',
  states: {
    open: {
      on: {
        NOTE: ({ actions }, enqueue) => {
          enqueue(actions.notify, 'noted');
        },
        CLOSE: { target: 'closed' },
      },
    },
    closed: {
      type: 'final',
      entry: ({ actions }, enqueue) => {
        enqueue(actions.notify, 'fixed');
      },
    },
  },
});

type DestroyOnDone = NonNullable<
  DurabilityMachineConfig<typeof ticketMachine>['destroyOnDone']
>;

const tables = (storage: FakeStorage): unknown[] =>
  storage.sql
    .exec("SELECT name FROM sqlite_master WHERE type = 'table'")
    .toArray();

const ticketDestroyedWhenDone = (context: ReturnType<typeof contextFor>) =>
  new DurabilityMachine({
    context,
    machine: ticketMachine,
    destroyOnDone: 'afterDeliveries',
  });

const ticketWithNotifications = (
  storage: FakeStorage,
  destroyOnDone: DestroyOnDone,
  deliver: (signal: AbortSignal) => void | Promise<void>
) => {
  const scheduler = new DurabilityScheduler({ context: contextFor(storage) });

  const notifications = new DurabilityOutbox<string>({
    scheduler,
    mode: 'queue',
    deliver: ({ signal }) => deliver(signal),
    retries: { delay: () => 1_000 },
  });

  const machine = new DurabilityMachine({
    scheduler,
    machine: ticketMachine.provide({
      actions: {
        notify: (resolution) => {
          notifications.stageSync(machine.idempotencyKey(), resolution);
        },
      },
    }),
    destroyOnDone,
  });

  return { scheduler, machine };
};

describe('a top-level final state', () => {
  it('ends the machine, announces it once, and leaves the storage alone', async () => {
    const storage = new FakeStorage();
    const events: string[] = [];

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: ticketMachine,
      onLifecycleEvent: (event) => {
        events.push(event.type);
      },
    });

    machine.start();
    machine.send({ type: 'CLOSE' });
    await flush();

    expect(machine.snapshot?.status).toBe('done');
    expect(events).toEqual(['started', 'transition', 'done']);
    expect(machine.send({ type: 'CLOSE' }).accepted).toBe(false);
    expect(tables(storage)).not.toEqual([]);
    expect(storage.alarmAt).toBeNull();
  });
});

describe('scheduler destruction with pending actor effects', () => {
  it.each(['delete', 'exit', 'subscriber shutdown'] as const)(
    'cleans up once after %s without starting a replacement',
    async (operation) => {
      const scheduler = new DurabilityScheduler({
        context: contextFor(new FakeStorage()),
      });

      const cleanup = vi.fn();
      const watch = vi.fn(() => cleanup);

      const machine = new DurabilityMachine({
        scheduler,
        machine: createMachine({
          id: 'monitor',
          initial: 'watching',
          states: {
            watching: {
              invoke: { src: createCallbackLogic(watch) },
              on: { STOP: { target: 'idle' } },
            },
            idle: { on: { START: { target: 'watching' } } },
          },
        }),
      });

      const monitor = machine.instance('monitor');
      monitor.start();
      await flush();
      expect(watch).toHaveBeenCalledOnce();

      const subscriber = vi.fn(() => {
        if (operation === 'subscriber shutdown') {
          void scheduler.destroy();
        }
      });

      machine.subscribe(subscriber);

      if (operation === 'delete') {
        monitor.delete();
        monitor.start();
      } else {
        monitor.send({ type: 'STOP' });
        monitor.send({ type: 'START' });
      }

      expect(cleanup).not.toHaveBeenCalled();

      if (operation === 'subscriber shutdown') {
        await flush();
      }

      await scheduler.destroy();
      await flush();
      expect(cleanup).toHaveBeenCalledOnce();
      expect(watch).toHaveBeenCalledOnce();
      expect(subscriber).toHaveBeenCalledTimes(
        operation === 'subscriber shutdown' ? 1 : 0
      );
    }
  );
});

describe('destroyOnDone', () => {
  it('refuses staging from actor cleanup after the empty-outbox check', async () => {
    const storage = new FakeStorage();
    const scheduler = new DurabilityScheduler({ context: contextFor(storage) });

    const cleanup = vi.fn(() => {
      try {
        return outbox.stageSync('late', 'closed');
      } catch (error) {
        return error;
      }
    });

    const machine = new DurabilityMachine({
      scheduler,
      destroyOnDone: 'afterDeliveries',
      machine: createMachine({
        id: 'ticket',
        initial: 'open',
        states: {
          open: {
            on: {
              WATCH: { target: 'watching' },
              CLOSE: { target: 'closed' },
            },
          },
          watching: {
            invoke: {
              src: createCallbackLogic(() => cleanup),
            },
          },
          closed: { type: 'final' },
        },
      }),
    });

    const outbox = new DurabilityOutbox<string>({
      scheduler,
      mode: 'queue',
      deliver: async () => undefined,
    });

    machine.start();
    const watcher = machine.instance('watcher');
    watcher.start();
    watcher.send({ type: 'WATCH' });
    await flush();
    machine.send({ type: 'CLOSE' });
    await flush();

    expect(cleanup).toHaveBeenCalledOnce();
    expect(cleanup.mock.results[0]?.value).toBeInstanceOf(
      DurabilityDestroyedError
    );
    expect(tables(storage)).toEqual([]);
  });

  it("deletes the object's storage once the machine is done and nothing waits to be delivered", async () => {
    const storage = new FakeStorage();
    const reported = vi.spyOn(console, 'error');

    const machine = ticketDestroyedWhenDone(contextFor(storage));

    machine.start();
    machine.send({ type: 'CLOSE' });
    expect(tables(storage)).not.toEqual([]);

    await flush();

    expect(tables(storage)).toEqual([]);
    expect(storage.alarmAt).toBeNull();
    expect(machine.snapshot?.status).toBe('done');
    expect(() => machine.send({ type: 'CLOSE' })).toThrow(
      DurabilityDestroyedError
    );

    await advance(60_000);
    expect(reported).not.toHaveBeenCalled();
  });

  it('keeps storage when an async transaction rolls back the final transition before an alarm', async () => {
    const storage = new FakeStorage();
    const machine = ticketDestroyedWhenDone(contextFor(storage));
    machine.start();
    await flush();

    await expect(
      storage.transaction(async () => {
        machine.send({ type: 'CLOSE' });
        await Promise.resolve();
        throw new Error('rolled back');
      })
    ).rejects.toThrow('rolled back');

    await machine.alarm();
    await flush();

    expect(tables(storage)).not.toEqual([]);
    expect(machine.snapshot?.value).toBe('open');
    expect(machine.send({ type: 'CLOSE' }).accepted).toBe(true);
    await flush();
    expect(tables(storage)).toEqual([]);
  });

  it('first lets an outbox in queue mode deliver what the final transition staged', async () => {
    const storage = new FakeStorage();
    const delivered = deferred();
    let deliveries = 0;

    const { machine } = ticketWithNotifications(
      storage,
      'afterDeliveries',
      () => {
        deliveries += 1;

        return delivered.promise;
      }
    );

    machine.start();
    machine.send({ type: 'CLOSE' });
    await advance(30_000);

    expect(deliveries).toBe(1);
    expect(tables(storage)).not.toEqual([]);

    delivered.resolve();
    await flush();

    expect(tables(storage)).toEqual([]);
    expect(storage.alarmAt).toBeNull();
  });

  it.each(['queue', 'replace'] as const)(
    'keeps an unattached %s outbox until it can deliver again',
    async (mode) => {
      const storage = new FakeStorage();
      const channel = 'notifications';
      const context = contextFor(storage);
      const delivered = vi.fn();

      const config =
        mode === 'queue'
          ? { mode, deliver: delivered }
          : { mode, publish: delivered };

      const outbox = new DurabilityOutbox<string>({
        context,
        channel,
        ...config,
      });

      outbox.stageSync('ticket-1', 'fixed');
      evict();

      const machine = ticketDestroyedWhenDone(contextFor(storage));

      machine.start();
      machine.send({ type: 'CLOSE' });
      await machine.alarm();
      await flush();
      expect(tables(storage)).not.toEqual([]);
      expect(delivered).not.toHaveBeenCalled();

      evict();
      const restored = contextFor(storage);

      const next = ticketDestroyedWhenDone(restored);

      const restoredOutbox = new DurabilityOutbox<string>({
        context: restored,
        channel,
        ...config,
      });

      expect(next.snapshot?.status).toBe('done');
      await restoredOutbox.alarm();
      await flush();
      expect(delivered).toHaveBeenCalledOnce();
      expect(tables(storage)).toEqual([]);
    }
  );

  it('waits for a delivery that is retried', async () => {
    const storage = new FakeStorage();
    let deliveries = 0;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const { machine } = ticketWithNotifications(
      storage,
      'afterDeliveries',
      () => {
        deliveries += 1;

        if (deliveries === 1) {
          throw new Error('no answer');
        }
      }
    );

    machine.start();
    machine.send({ type: 'CLOSE' });
    await flush();

    expect(deliveries).toBe(1);
    expect(tables(storage)).not.toEqual([]);

    await advance(1_001);

    expect(deliveries).toBe(2);
    expect(tables(storage)).toEqual([]);
  });

  it('waits for what an outbox in replace mode on the same scheduler has not published', async () => {
    const storage = new FakeStorage();
    const scheduler = new DurabilityScheduler({ context: contextFor(storage) });
    const published = deferred();

    const statuses = new DurabilityOutbox<string>({
      scheduler,
      publish: () => published.promise,
    });

    const machine = new DurabilityMachine({
      scheduler,
      machine: ticketMachine.provide({
        actions: {
          notify: (resolution) => {
            statuses.stageSync('ticket-1', resolution);
          },
        },
      }),
      destroyOnDone: 'afterDeliveries',
    });

    machine.start();
    machine.send({ type: 'CLOSE' });
    await flush();
    expect(tables(storage)).not.toEqual([]);

    published.resolve();
    await flush();
    expect(tables(storage)).toEqual([]);
  });

  it('discards what an outbox holds when asked to, aborting the delivery in flight', async () => {
    const storage = new FakeStorage();
    const signals: AbortSignal[] = [];

    const { machine } = ticketWithNotifications(
      storage,
      'discardDeliveries',
      (signal) => {
        signals.push(signal);

        return new Promise(() => undefined);
      }
    );

    machine.start();
    machine.send({ type: 'NOTE' });
    await flush();
    machine.send({ type: 'CLOSE' });

    const destroyWaitMs = 30_000;
    await advance(destroyWaitMs);

    expect(signals).toHaveLength(1);
    expect(signals[0]?.reason).toBeInstanceOf(DurabilityDestroyedError);
    expect(tables(storage)).toEqual([]);
    expect(storage.alarmAt).toBeNull();
  });

  it('still destroys the storage when the object was evicted after the final commit', async () => {
    const storage = new FakeStorage();

    const first = ticketDestroyedWhenDone(contextFor(storage));

    first.start();
    first.send({ type: 'CLOSE' });
    evict();
    expect(tables(storage)).not.toEqual([]);

    const second = ticketDestroyedWhenDone(contextFor(storage));

    await second.alarm();
    await flush();

    expect(tables(storage)).toEqual([]);
  });

  it('leaves the storage alone when a keyed instance is done', async () => {
    const storage = new FakeStorage();

    const machine = ticketDestroyedWhenDone(contextFor(storage));

    const keyed = machine.instance('item-1');
    keyed.start();
    keyed.send({ type: 'CLOSE' });
    await flush();

    expect(keyed.snapshot?.status).toBe('done');
    expect(tables(storage)).not.toEqual([]);
  });
});
