import { createAsyncLogic, setup, types } from 'xstate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MachineNotStartedError } from '../errors';
import type { Json } from '../serialization';
import { contextFor, FakeStorage } from '../test-fakes';
import { DurabilityMachine, type DurabilityMachineEvent } from './index';
import {
  advance,
  evict,
  flush,
  rows,
  start,
  storedMachine,
  storedTimers,
  useFakeClock,
} from './test-support';

beforeEach(useFakeClock);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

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

const items = (storage = new FakeStorage()) => {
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

/** The lifecycle events about starts, deletions and rollbacks, as `<key>:<type>`. */
const instanceEvents = (events: DurabilityMachineEvent[]): string[] =>
  events.flatMap((event) =>
    ['started', 'deleted', 'rolled_back'].includes(event.type)
      ? [`${event.key}:${event.type}`]
      : []
  );

/** Counts the reads of instance rows from now on. */
const countRowReads = (storage: FakeStorage) => {
  const exec = vi.spyOn(storage.sql, 'exec');

  return () =>
    exec.mock.calls.filter(([query]) => /^\s*SELECT revision,/.test(query))
      .length;
};

/** The persisted snapshot XState stored for an instance. */
const storedSnapshot = (storage: FakeStorage, key?: string): Json =>
  JSON.parse(String(storedMachine(storage, key)?.['snapshot']));

describe('keyed instances', () => {
  it('keeps each instance in its own snapshot row with its own timers and child actors', async () => {
    const { storage, machine, synced } = items();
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

    vi.setSystemTime(start + 30_000);
    book.send({ type: 'SYNC' });
    await advance(30_000);
    await machine.alarm();

    // Each instance's timer runs from when that instance entered the state.
    expect(pen.snapshot?.value).toBe('stale');
    expect(book.snapshot?.value).toBe('listed');
  });

  it('leaves the default instance and its row untouched', () => {
    const { storage, machine } = items();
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
    const { machine } = items();

    expect(() => machine.instance('ghost').send({ type: 'SYNC' })).toThrow(
      new MachineNotStartedError('ghost')
    );
    expect(() => machine.instance('')).toThrow(
      new TypeError('Machine instance keys must be non-empty strings')
    );
  });

  it('restores the timers and child actors of every instance after an eviction', async () => {
    const first = items();
    first.machine.instance('pen').start({ name: 'pen' });
    const lamp = first.machine.instance('lamp');
    lamp.start({ name: 'lamp' });
    lamp.send({ type: 'PACK' });
    await flush();
    expect(first.packing.map((run) => run.name)).toEqual(['lamp']);

    evict();
    vi.setSystemTime(start + 60_000);

    const second = items(first.storage);
    await flush();

    expect(second.machine.instance('pen').snapshot?.value).toBe('stale');
    expect(second.machine.instance('lamp').snapshot?.value).toBe('packing');
    expect(second.packing.map((run) => run.name)).toEqual(['lamp']);
  });

  it('deletes an instance with its row and timers and stops its child actor', async () => {
    const { storage, machine, packing } = items();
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
    const { storage, machine } = items();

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
    const { storage, machine, packing } = items();
    const lamp = machine.instance('lamp');
    lamp.start({ name: 'lamp' });
    lamp.send({ type: 'PACK' });
    await flush();
    const before = storedMachine(storage, 'lamp');

    expect(() =>
      storage.transactionSync(() => {
        lamp.delete();
        throw new Error('rolled back');
      })
    ).toThrow('rolled back');

    await flush();

    expect(storedMachine(storage, 'lamp')).toEqual(before);
    expect(lamp.snapshot?.value).toBe('packing');

    // The actor that ran belongs to what was dropped from memory: it is
    // stopped, and the stored instance's is started in its place.
    expect(packing.map(({ signal }) => signal.aborted)).toEqual([true, false]);

    expect(lamp.send({ type: 'SHIP' }).snapshot.value).toBe('shipped');
    await flush();
    expect(packing.map(({ signal }) => signal.aborted)).toEqual([true, true]);
  });

  it('sends an event to the stored instance in the same turn as its rolled-back deletion', () => {
    const { storage, machine } = items();
    const lamp = machine.instance('lamp');
    lamp.start({ name: 'lamp' });

    expect(() =>
      storage.transactionSync(() => {
        lamp.delete();
        throw new Error('rolled back');
      })
    ).toThrow('rolled back');

    // Memory still says the instance is gone.
    const sent = lamp.send({ type: 'PACK' });

    expect(sent.accepted).toBe(true);
    expect(sent.snapshot.value).toBe('packing');
  });

  it('answers that nothing was deleted when the start before it in the same turn was rolled back', () => {
    const { storage, machine } = items();
    const lamp = machine.instance('lamp');

    expect(() =>
      storage.transactionSync(() => {
        lamp.start({ name: 'lamp' });
        throw new Error('rolled back');
      })
    ).toThrow('rolled back');

    expect(lamp.delete()).toBe(false);
  });

  it("stops a running child actor when the caller's transaction rolls back the step that left its state", async () => {
    const { storage, machine, packing } = items();
    const lamp = machine.instance('lamp');
    lamp.start({ name: 'lamp' });
    lamp.send({ type: 'PACK' });
    await flush();

    expect(() =>
      storage.transactionSync(() => {
        lamp.send({ type: 'SHIP' });
        throw new Error('rolled back');
      })
    ).toThrow('rolled back');

    await flush();

    // The snapshot in memory had left the state, so only the step's pending
    // stop knew the actor; the stored instance's actor runs in its place.
    expect(lamp.snapshot?.value).toBe('packing');
    expect(packing.map(({ signal }) => signal.aborted)).toEqual([true, false]);
  });

  it('tells observers nothing of an instance started and deleted in a rolled-back transaction, and all of those around it', async () => {
    const { storage, machine, events } = items();
    const changes: string[] = [];

    machine.subscribe(({ key, snapshot }) => {
      changes.push(`${key}:${String(snapshot.value)}`);
    });

    storage.transactionSync(() => {
      machine.instance('pen').start({ name: 'pen' });
      machine.instance('pen').delete();
    });

    expect(() =>
      storage.transactionSync(() => {
        machine.instance('lamp').start({ name: 'lamp' });
        machine.instance('lamp').delete();
        throw new Error('rolled back');
      })
    ).toThrow('rolled back');

    // A later deletion of another instance stores a higher sequence number.
    machine.instance('cup').start({ name: 'cup' });
    machine.instance('cup').delete();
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
    const { storage, machine, events } = items();
    const lamp = machine.instance('lamp');
    const changes: string[] = [];

    machine.subscribe(({ key, snapshot }) => {
      changes.push(`${key}:${String(snapshot.value)}`);
    });

    expect(() =>
      storage.transactionSync(() => {
        lamp.start({ name: 'lamp' });
        lamp.send({ type: 'SYNC' });
        lamp.delete();
        throw new Error('rolled back');
      })
    ).toThrow('rolled back');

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
    const { storage, machine, synced } = items();
    const lamp = machine.instance('lamp');
    lamp.start({ name: 'lamp' });
    lamp.send({ type: 'PACK' });
    await flush();
    const before = storedMachine(storage, 'lamp');

    // The instance started again reaches the revision the stored one has.
    expect(() =>
      storage.transactionSync(() => {
        lamp.delete();
        lamp.start({ name: 'lamp' });
        lamp.send({ type: 'SYNC' });
        throw new Error('rolled back');
      })
    ).toThrow('rolled back');

    await flush();

    expect(storedMachine(storage, 'lamp')).toEqual(before);
    expect(lamp.snapshot?.value).toBe('packing');
    expect(synced).toEqual([]);

    expect(lamp.send({ type: 'SHIP' }).snapshot.value).toBe('shipped');
  });
});

describe('keyed instances in memory', () => {
  it('reads an instance without a row from storage each time instead of keeping it', () => {
    const { storage, machine } = items();
    const rowReads = countRowReads(storage);

    for (let probe = 0; probe < 3; probe += 1) {
      expect(machine.instance('ghost').snapshot).toBeUndefined();
    }

    expect(rowReads()).toBe(3);
  });

  it('keeps a deleted instance until its deletion is confirmed, and then no longer', async () => {
    const { storage, machine } = items();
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
          ADD: ({ actions, context }, enq) => {
            const count = context.items + 1;
            enq(actions.listItem, count);

            return { context: { items: count } };
          },
          ADD_LOCKED: ({ actions, context }, enq) => {
            enq(actions.listItem, context.items);
            enq(actions.refuse);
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
          // Another helper's instance is started inside this transition.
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
    // The parent's snapshot holds only its own context.
    expect(storedSnapshot(storage)).toMatchObject({
      context: { items: 2 },
      children: {},
    });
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
