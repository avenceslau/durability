import { createAsyncLogic, setup, types } from 'xstate';
import { describe, expect, it, vi } from 'vitest';
import { MachineNotStartedError } from '../../shared/errors';
import { contextFor, FakeStorage } from '../../test-fakes';
import { DurabilityMachine, type DurabilityMachineEvent } from '../index';
import { readDeletionSequence } from '../persistence/store';
import {
  advance,
  evict,
  flush,
  inRolledBackTransaction,
  rows,
  start,
  storedMachine,
  storedSnapshot,
  storedTimers,
  useFakeClockInEachTest,
} from './support';

useFakeClockInEachTest();

const itemMachine = setup({
  schemas: {
    context: types<{ name: string; synced: number }>(),
    input: types<{ name: string }>(),
    events: {
      SYNC: types<{}>(),
      PACK: types<{}>(),
      SHIP: types<{}>(),
    },
  },
  actors: {
    sync: createAsyncLogic<number, { name: string }>({
      run: async ({ input }) => input.name.length,
    }),
    pack: createAsyncLogic<void, { name: string }>({
      run: () => new Promise<void>(() => undefined),
    }),
  },
}).createMachine({
  id: 'item',
  initial: 'listed',
  context: ({ input }) => ({ name: input.name, synced: 0 }),
  states: {
    listed: {
      after: { 60_000: { target: 'stale' } },
      on: { SYNC: { target: 'syncing' }, PACK: { target: 'packing' } },
    },
    syncing: {
      invoke: {
        src: 'sync',
        input: ({ context }) => ({ name: context.name }),
        onDone: ({ event }) => ({
          target: 'listed',
          context: { synced: event.output },
        }),
      },
    },
    packing: {
      invoke: {
        src: 'pack',
        input: ({ context }) => ({ name: context.name }),
      },
      on: { SHIP: { target: 'shipped' } },
    },
    stale: {},
    shipped: { type: 'final' },
  },
});

const keyedItems = (storage = new FakeStorage()) => {
  const synced: string[] = [];
  const packing: Array<{ name: string; signal: AbortSignal }> = [];
  const events: DurabilityMachineEvent[] = [];

  const machine = new DurabilityMachine({
    context: contextFor(storage),
    onLifecycleEvent: (event) => {
      events.push(event);
    },
    machine: itemMachine.provide({
      actors: {
        sync: createAsyncLogic<number, { name: string }>({
          run: async ({ input }) => {
            synced.push(input.name);

            return input.name.length;
          },
        }),
        pack: createAsyncLogic<void, { name: string }>({
          run: ({ input, signal }) => {
            packing.push({ name: input.name, signal });

            return new Promise<void>(() => undefined);
          },
        }),
      },
    }),
  });

  return { storage, machine, synced, packing, events };
};

const instanceEvents = (events: DurabilityMachineEvent[]): string[] =>
  events.flatMap((event) =>
    ['started', 'deleted', 'rolled_back'].includes(event.type)
      ? [`${event.key}:${event.type}`]
      : []
  );

const countRowReads = (storage: FakeStorage) => {
  const exec = vi.spyOn(storage.sql, 'exec');

  return () =>
    exec.mock.calls.filter(([query]) => /^\s*SELECT revision,/.test(query))
      .length;
};

describe('keyed instances', () => {
  it('recovers a keyed actor on alarm after its exit rolls back asynchronously', async () => {
    const { storage, machine, packing } = keyedItems();
    const lamp = machine.instance('lamp');
    lamp.start({ name: 'lamp' });
    lamp.send({ type: 'PACK' });
    await flush();

    await expect(
      storage.transaction(async () => {
        lamp.send({ type: 'SHIP' });
        await Promise.resolve();
        expect(packing[0]?.signal.aborted).toBe(true);
        throw new Error('rolled back');
      })
    ).rejects.toThrow('rolled back');

    const alarm = machine.alarm();
    await flush();
    expect(lamp.snapshot?.value).toBe('packing');
    expect(packing).toHaveLength(2);
    expect(packing[1]?.signal.aborted).toBe(false);
    lamp.send({ type: 'SHIP' });
    await alarm;
  });

  it('keeps each instance in its own snapshot row with its own timers and child actors', async () => {
    const { storage, machine, synced } = keyedItems();
    const pen = machine.instance('pen');
    const book = machine.instance('book');

    pen.start({ name: 'pen' });
    book.start({ name: 'notebook' });
    book.send({ type: 'SYNC' });

    expect(machine.keys()).toEqual(['book', 'pen']);
    expect(machine.snapshot).toBeUndefined();
    expect(storedSnapshot(storage, 'pen')).toMatchObject({
      value: 'listed',
      context: { name: 'pen', synced: 0 },
    });
    expect(storedMachine(storage, 'book')).toMatchObject({ live_work: 1 });
    expect(rows(storage, 'durability_machine_timers')).toMatchObject([
      { machine: 'pen' },
    ]);

    await flush();
    expect(synced).toEqual(['notebook']);
    expect(book.snapshot?.context.synced).toBe(8);
    expect(pen.snapshot?.context.synced).toBe(0);
  });

  it('times each instance from its own state entry', async () => {
    const { machine } = keyedItems();
    const pen = machine.instance('pen');
    const book = machine.instance('book');
    pen.start({ name: 'pen' });
    book.start({ name: 'book' });

    vi.setSystemTime(start + 30_000);
    book.send({ type: 'SYNC' });
    await advance(30_000);
    await machine.alarm();

    expect(pen.snapshot?.value).toBe('stale');
    expect(book.snapshot?.value).toBe('listed');
  });

  it('leaves the default instance and its row untouched', () => {
    const { storage, machine } = keyedItems();
    machine.start({ name: 'catalogue' });
    const before = storedMachine(storage);

    for (const name of ['pen', 'book', 'lamp']) {
      machine.instance(name).start({ name });
    }

    expect(storedMachine(storage)).toEqual(before);
    expect(machine.snapshot?.context.name).toBe('catalogue');
    expect(rows(storage, 'durability_machines')).toHaveLength(4);
    expect(machine.keys()).toEqual(['book', 'lamp', 'pen']);
  });

  it('refuses an event for an instance that was not started', () => {
    const { machine } = keyedItems();

    expect(() => machine.instance('ghost').send({ type: 'SYNC' })).toThrow(
      new MachineNotStartedError('ghost')
    );
    expect(() => machine.instance('')).toThrow(
      new TypeError('Machine instance keys must be non-empty strings')
    );
  });

  it('retries an unreadable snapshot without blocking or restarting a healthy neighbor', async () => {
    const { machine, storage } = keyedItems();

    for (const name of ['book', 'lamp']) {
      const order = machine.instance(name);
      order.start({ name });
      order.send({ type: 'PACK' });
    }

    await flush();
    evict();
    const saved = String(storedMachine(storage, 'book')?.['snapshot']);
    storage.sql.exec(
      `UPDATE durability_machines SET snapshot = json_set(snapshot, '$.value', 'removed')
       WHERE key = 'book'`
    );

    const reported = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    const recovered = keyedItems(storage);
    await flush();
    expect(recovered.packing.map((run) => run.name)).toEqual(['lamp']);
    expect(reported).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'durability.machine.restore_failed',
        key: 'book',
      })
    );

    await advance(14_999);
    const early = recovered.machine.alarm();
    await flush();
    expect(reported).toHaveBeenCalledOnce();
    storage.sql.exec(
      "UPDATE durability_machines SET snapshot = ? WHERE key = 'book'",
      saved
    );

    await advance(1);
    const retry = recovered.machine.alarm();
    await flush();
    expect(recovered.packing.map((run) => run.name)).toEqual(['lamp', 'book']);
    recovered.machine.instance('lamp').send({ type: 'SHIP' });
    recovered.machine.instance('book').send({ type: 'SHIP' });
    await Promise.all([early, retry]);
  });

  it('keeps keyed work running when the default snapshot cannot be checked for destruction', async () => {
    const { machine, storage } = keyedItems();
    machine.start({ name: 'catalogue' });
    machine.send({ type: 'PACK' });
    const lamp = machine.instance('lamp');
    lamp.start({ name: 'lamp' });
    lamp.send({ type: 'PACK' });
    await flush();
    evict();
    storage.sql.exec(
      `UPDATE durability_machines SET snapshot = json_set(snapshot, '$.value', 'removed')
       WHERE key = ''`
    );

    const reported = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    const recovered = new DurabilityMachine({
      context: contextFor(storage),
      machine: itemMachine,
      destroyOnDone: 'afterDeliveries',
    });

    await flush();
    expect(reported).toHaveBeenCalledOnce();
    recovered.instance('lamp').send({ type: 'SHIP' });
    await flush();
    expect(recovered.keys()).toEqual(['lamp']);
    expect(storedMachine(storage, 'lamp')).toMatchObject({ live_work: 0 });
    expect(reported).toHaveBeenCalledOnce();
  });

  it('restores the timers and child actors of every instance after an eviction', async () => {
    const first = keyedItems();
    first.machine.instance('pen').start({ name: 'pen' });
    const lamp = first.machine.instance('lamp');
    lamp.start({ name: 'lamp' });
    lamp.send({ type: 'PACK' });
    await flush();
    expect(first.packing.map((run) => run.name)).toEqual(['lamp']);

    evict();
    vi.setSystemTime(start + 60_000);

    const second = keyedItems(first.storage);
    await flush();

    expect(second.machine.instance('pen').snapshot?.value).toBe('stale');
    expect(second.machine.instance('lamp').snapshot?.value).toBe('packing');
    expect(second.packing.map((run) => run.name)).toEqual(['lamp']);
  });

  it('deletes an instance with its row and timers and stops its child actor', async () => {
    const { storage, machine, packing } = keyedItems();
    const lamp = machine.instance('lamp');
    lamp.start({ name: 'lamp' });
    lamp.send({ type: 'PACK' });
    machine.instance('pen').start({ name: 'pen' });
    await flush();

    expect(lamp.delete()).toBe(true);
    await flush();

    expect(packing[0]?.signal.aborted).toBe(true);
    expect(lamp.snapshot).toBeUndefined();
    expect(storedMachine(storage, 'lamp')).toBeUndefined();
    expect(machine.keys()).toEqual(['pen']);
    expect(lamp.delete()).toBe(false);

    const cup = machine.instance('cup');
    cup.start({ name: 'cup' });
    expect(storedTimers(storage)).toHaveLength(2);

    cup.delete();
    expect(rows(storage, 'durability_machine_timers')).toMatchObject([
      { machine: 'pen' },
    ]);

    expect(lamp.start({ name: 'lamp' }).value).toBe('listed');
  });

  it('can delete a finished instance from a subscriber, leaving no row behind', async () => {
    const { storage, machine } = keyedItems();

    machine.subscribe(({ key, snapshot }) => {
      if (key !== undefined && snapshot.status === 'done') {
        machine.instance(key).delete();
      }
    });

    const lamp = machine.instance('lamp');
    lamp.start({ name: 'lamp' });
    lamp.send({ type: 'PACK' });
    lamp.send({ type: 'SHIP' });
    await flush();

    expect(rows(storage, 'durability_machines')).toEqual([]);
    expect(rows(storage, 'durability_machine_timers')).toEqual([]);
    expect(machine.keys()).toEqual([]);
  });
});

describe('keyed instances and rollbacks', () => {
  it("keeps an instance when the caller's transaction rolls its deletion back, and starts its child actor again", async () => {
    const { storage, machine, packing } = keyedItems();
    const lamp = machine.instance('lamp');
    lamp.start({ name: 'lamp' });
    lamp.send({ type: 'PACK' });
    await flush();
    const before = storedMachine(storage, 'lamp');

    inRolledBackTransaction(storage, () => {
      lamp.delete();
    });

    await flush();

    expect(storedMachine(storage, 'lamp')).toEqual(before);
    expect(lamp.snapshot?.value).toBe('packing');

    expect(packing).toHaveLength(2);
    const [original, restored] = packing;
    expect(original?.signal.aborted).toBe(true);
    expect(restored?.signal.aborted).toBe(false);

    expect(lamp.send({ type: 'SHIP' }).snapshot.value).toBe('shipped');
    await flush();
    expect(packing.map(({ signal }) => signal.aborted)).toEqual([true, true]);
  });

  it('sends an event to the stored instance in the same turn as its rolled-back deletion', () => {
    const { storage, machine } = keyedItems();
    const lamp = machine.instance('lamp');
    lamp.start({ name: 'lamp' });

    inRolledBackTransaction(storage, () => {
      lamp.delete();
    });

    expect(lamp.snapshot).toBeUndefined();
    const sent = lamp.send({ type: 'PACK' });

    expect(sent.accepted).toBe(true);
    expect(sent.snapshot.value).toBe('packing');
  });

  it('answers that nothing was deleted when the start before it in the same turn was rolled back', () => {
    const { storage, machine } = keyedItems();
    const lamp = machine.instance('lamp');

    inRolledBackTransaction(storage, () => {
      lamp.start({ name: 'lamp' });
    });

    expect(lamp.delete()).toBe(false);
  });

  it("stops a running child actor when the caller's transaction rolls back the step that left its state", async () => {
    const { storage, machine, packing } = keyedItems();
    const lamp = machine.instance('lamp');
    lamp.start({ name: 'lamp' });
    lamp.send({ type: 'PACK' });
    await flush();

    inRolledBackTransaction(storage, () => {
      lamp.send({ type: 'SHIP' });
    });

    await flush();

    // The snapshot in memory had left the state, so only the step's pending
    // stop knew the actor; the stored instance's actor runs in its place.
    expect(lamp.snapshot?.value).toBe('packing');
    expect(packing.map(({ signal }) => signal.aborted)).toEqual([true, false]);
  });

  it('tells observers nothing of an instance started and deleted in a rolled-back transaction, and all of those around it', async () => {
    const { storage, machine, events } = keyedItems();
    const changes: string[] = [];

    machine.subscribe(({ key, snapshot }) => {
      changes.push(`${key}:${String(snapshot.value)}`);
    });

    storage.transactionSync(() => {
      machine.instance('pen').start({ name: 'pen' });
      machine.instance('pen').delete();
    });

    let rolledBackSequence = 0;
    inRolledBackTransaction(storage, () => {
      machine.instance('lamp').start({ name: 'lamp' });
      machine.instance('lamp').delete();
      rolledBackSequence = readDeletionSequence(storage.sql, 'default');
    });

    machine.instance('cup').start({ name: 'cup' });
    machine.instance('cup').delete();
    expect(readDeletionSequence(storage.sql, 'default')).toBeGreaterThan(
      rolledBackSequence
    );
    await flush();

    expect(changes).toEqual(['pen:listed', 'cup:listed']);
    expect(instanceEvents(events)).toEqual([
      'pen:started',
      'pen:deleted',
      'lamp:rolled_back',
      'cup:started',
      'cup:deleted',
    ]);
    expect(machine.keys()).toEqual([]);
  });

  it('starts an instance again after its start and deletion were rolled back in the same turn', async () => {
    const { storage, machine, events } = keyedItems();
    const lamp = machine.instance('lamp');
    const changes: string[] = [];

    machine.subscribe(({ key, snapshot }) => {
      changes.push(`${key}:${String(snapshot.value)}`);
    });

    inRolledBackTransaction(storage, () => {
      lamp.start({ name: 'lamp' });
      lamp.send({ type: 'SYNC' });
      lamp.delete();
    });

    lamp.start({ name: 'lamp' });
    await flush();

    expect(changes).toEqual(['lamp:listed']);
    expect(instanceEvents(events)).toEqual([
      'lamp:rolled_back',
      'lamp:started',
    ]);
    expect(machine.keys()).toEqual(['lamp']);
    expect(lamp.snapshot?.value).toBe('listed');
  });

  it('keeps the stored instance when a rolled-back transaction deleted it and started it again', async () => {
    const { storage, machine, synced } = keyedItems();
    const lamp = machine.instance('lamp');
    lamp.start({ name: 'lamp' });
    lamp.send({ type: 'PACK' });
    await flush();
    const before = storedMachine(storage, 'lamp');

    inRolledBackTransaction(storage, () => {
      lamp.delete();
      lamp.start({ name: 'lamp' });
      lamp.send({ type: 'SYNC' });
    });

    await flush();

    expect(storedMachine(storage, 'lamp')).toEqual(before);
    expect(lamp.snapshot?.value).toBe('packing');
    expect(synced).toEqual([]);

    expect(lamp.send({ type: 'SHIP' }).snapshot.value).toBe('shipped');
  });
});

describe('keyed instances in memory', () => {
  it('reads an instance without a row from storage each time instead of keeping it', () => {
    const { storage, machine } = keyedItems();
    const rowReads = countRowReads(storage);

    for (let probe = 0; probe < 3; probe += 1) {
      expect(machine.instance('ghost').snapshot).toBeUndefined();
    }

    expect(rowReads()).toBe(3);
  });

  it('keeps a deleted instance until its deletion is confirmed, and then no longer', async () => {
    const { storage, machine } = keyedItems();
    const lamp = machine.instance('lamp');
    lamp.start({ name: 'lamp' });
    await flush();
    const rowReads = countRowReads(storage);

    lamp.delete();
    expect(lamp.snapshot).toBeUndefined();
    expect(rowReads()).toBe(0);

    await flush();
    expect(lamp.snapshot).toBeUndefined();
    expect(rowReads()).toBe(1);
  });
});

describe('a machine that keeps a machine per item', () => {
  const cartMachine = setup({
    schemas: {
      context: types<{ items: number }>(),
      events: { ADD: types<{}>(), ADD_LOCKED: types<{}>() },
    },
    actions: {
      listItem: (_count: number) => undefined,
      refuse: () => undefined,
    },
  }).createMachine({
    id: 'cart',
    initial: 'open',
    context: { items: 0 },
    states: {
      open: {
        on: {
          ADD: ({ actions, context }, enqueue) => {
            const count = context.items + 1;
            enqueue(actions.listItem, count);

            return { context: { items: count } };
          },
          ADD_LOCKED: ({ actions, context }, enqueue) => {
            enqueue(actions.listItem, context.items);
            enqueue(actions.refuse);
          },
        },
      },
    },
  });

  const build = (storage: FakeStorage) => {
    const context = contextFor(storage);

    const itemMachines = new DurabilityMachine({
      context,
      channel: 'items',
      machine: itemMachine,
    });

    const cart = new DurabilityMachine({
      context,
      machine: cartMachine.provide({
        actions: {
          listItem: (count: number) => {
            itemMachines
              .instance(`item-${count}`)
              .start({ name: `item ${count}` });
          },
          refuse: () => {
            throw new Error('cart is locked');
          },
        },
      }),
    });

    cart.start();

    return { cart, itemMachines };
  };

  it("starts the item's machine in the commit of the parent's transition", () => {
    const storage = new FakeStorage();
    const { cart, itemMachines } = build(storage);

    cart.send({ type: 'ADD' });
    cart.send({ type: 'ADD' });

    expect(itemMachines.keys()).toEqual(['item-1', 'item-2']);
    expect(itemMachines.instance('item-2').snapshot?.value).toBe('listed');
    expect(storedTimers(storage)).toHaveLength(2);
    const snapshot = storedSnapshot(storage);
    expect(snapshot).toHaveProperty('context', { items: 2 });
    expect(snapshot).toHaveProperty('children', {});
  });

  it("leaves no item behind when the parent's transition fails", async () => {
    const storage = new FakeStorage();
    const { cart, itemMachines } = build(storage);

    expect(() => cart.send({ type: 'ADD_LOCKED' })).toThrow('cart is locked');
    await flush();

    expect(itemMachines.keys()).toEqual([]);
    expect(itemMachines.instance('item-0').snapshot).toBeUndefined();
    expect(storedTimers(storage)).toEqual([]);
  });
});
