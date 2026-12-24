import {
  createCallbackLogic,
  createMachine,
  createObservableLogic,
  createStepLogic,
  setup,
  types,
  type AnyActorLogic,
  type InspectionEvent,
} from 'xstate';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DurabilityScheduler } from '../../scheduler/index';
import { contextFor, FakeStorage } from '../../test-fakes';
import { encodeSnapshot } from '../persistence/snapshot';
import {
  DurabilityMachine,
  MachineActionError,
  MachineNotStartedError,
  MachineSnapshotError,
  MachineTransitionInProgressError,
  MachineUnsupportedError,
  type DurabilityMachineEvent,
} from '../public';
import {
  countWrites,
  evict,
  flush,
  inRolledBackTransaction,
  rows,
  start,
  storedMachine,
  storedSnapshot,
  useFakeClockInEachTest,
} from './support';

useFakeClockInEachTest();

const subscriptionMachine = createMachine({
  id: 'subscription',
  schemas: {
    context: types<{ renewals: number; reason?: string | undefined }>(),
    events: {
      ACTIVATE: types<{}>(),
      RENEW: types<{}>(),
      TOUCH: types<{}>(),
      CANCEL: types<{ reason?: string }>(),
    },
  },
  initial: 'trial',
  context: { renewals: 0 },
  states: {
    trial: {
      on: {
        ACTIVATE: { target: 'active' },
        CANCEL: { target: 'cancelled' },
      },
    },
    active: {
      on: {
        RENEW: ({ context }) => ({
          context: { renewals: context.renewals + 1 },
        }),
        TOUCH: {},
        CANCEL: ({ event }) => ({
          target: 'cancelled',
          context: { reason: event.reason },
        }),
      },
    },
    cancelled: { type: 'final' },
  },
});

const subscription = (storage = new FakeStorage()) => {
  const events: DurabilityMachineEvent[] = [];

  const machine = new DurabilityMachine({
    context: contextFor(storage),
    machine: subscriptionMachine,
    onLifecycleEvent: (event) => {
      events.push(event);
    },
  });

  return { storage, machine, events };
};

describe('one event, one commit', () => {
  it('has no snapshot before start and refuses events until then', () => {
    const { storage, machine } = subscription();

    expect(machine.snapshot).toBeUndefined();
    expect(() => machine.send({ type: 'ACTIVATE' })).toThrow(
      new MachineNotStartedError(undefined)
    );
    expect(rows(storage, 'durability_machines')).toEqual([]);
  });

  it('starts once and returns the stored snapshot afterwards', () => {
    const { storage, machine } = subscription();

    expect(machine.start().value).toBe('trial');
    machine.send({ type: 'ACTIVATE' });

    expect(machine.start().value).toBe('active');
    expect(rows(storage, 'durability_machines')).toHaveLength(1);
  });

  it('writes the new snapshot in the synchronous block of send and nothing else', () => {
    const { storage, machine } = subscription();
    machine.start();
    const writes = countWrites(storage);

    const sent = machine.send({ type: 'ACTIVATE' });

    expect(sent.accepted).toBe(true);
    expect(sent.snapshot.value).toBe('active');
    expect(machine.snapshot?.value).toBe('active');
    expect(storedMachine(storage)).toMatchObject({ revision: 2, live_work: 0 });
    expect(storedSnapshot(storage)).toMatchObject({
      status: 'active',
      value: 'active',
      context: { renewals: 0 },
    });
    expect(writes.rows()).toEqual({ durability_machines: 1 });
    expect(writes.setAlarms()).toBe(0);
  });

  it('returns an event the state has no transition for as not accepted and writes nothing', () => {
    const { storage, machine, events } = subscription();
    const before = machine.start();
    const writes = countWrites(storage);

    const sent = machine.send({ type: 'RENEW' });

    expect(sent.accepted).toBe(false);
    expect(sent.snapshot.value).toBe('trial');
    expect(sent.snapshot).toBe(before);
    expect(writes.total()).toBe(0);
    expect(events[events.length - 1]).toMatchObject({
      type: 'event_refused',
      event: 'RENEW',
      state: 'trial',
    });
  });

  it('writes a transition that keeps the state and the context as a new revision', () => {
    const { storage, machine } = subscription();
    machine.start();
    machine.send({ type: 'ACTIVATE' });
    const writes = countWrites(storage);

    expect(machine.send({ type: 'TOUCH' }).accepted).toBe(true);
    expect(writes.rows()).toEqual({ durability_machines: 1 });
    expect(storedMachine(storage)).toMatchObject({ revision: 3 });
  });

  it('refuses every event once the machine is done', () => {
    const { storage, machine } = subscription();
    machine.start();
    machine.send({ type: 'ACTIVATE' });
    machine.send({ type: 'CANCEL', reason: 'moved' });
    const writes = countWrites(storage);

    expect(machine.snapshot?.status).toBe('done');
    expect(machine.send({ type: 'ACTIVATE' }).accepted).toBe(false);
    expect(machine.send({ type: 'CANCEL' }).accepted).toBe(false);
    expect(machine.snapshot?.context.reason).toBe('moved');
    expect(writes.total()).toBe(0);
  });

  it.each(['xstate.done.actor', 'xstate.timer', 'durability.interrupted'])(
    'rejects an event of type %s, which the machine sends itself',
    (type) => {
      const { storage, machine } = subscription();
      machine.start();

      const forged: { type: 'ACTIVATE' } = JSON.parse(JSON.stringify({ type }));

      expect(() => machine.send(forged)).toThrow(
        new TypeError(`Events of type "${type}" are sent by the machine itself`)
      );
      expect(storedMachine(storage)).toMatchObject({ revision: 1 });
    }
  );

  it("commits with the caller's writes of the same synchronous transaction", () => {
    const { storage, machine } = subscription();
    storage.sql.exec('CREATE TABLE invoices (id TEXT PRIMARY KEY)');
    machine.start();

    storage.transactionSync(() => {
      storage.sql.exec("INSERT INTO invoices VALUES ('first')");
      machine.send({ type: 'ACTIVATE' });
    });

    expect(rows(storage, 'invoices')).toHaveLength(1);
    expect(storedSnapshot(storage)).toMatchObject({ value: 'active' });
  });

  it("commits with the caller's writes of the same asynchronous transaction", async () => {
    const { storage, machine } = subscription();
    storage.sql.exec('CREATE TABLE invoices (id TEXT PRIMARY KEY)');
    machine.start();

    await storage.transaction(async () => {
      storage.sql.exec("INSERT INTO invoices VALUES ('first')");
      machine.send({ type: 'ACTIVATE' });
    });

    expect(rows(storage, 'invoices')).toHaveLength(1);
    expect(storedSnapshot(storage)).toMatchObject({ value: 'active' });
  });

  it("leaves no trace when the caller's transaction rolls back", async () => {
    const { storage, machine, events } = subscription();
    storage.sql.exec('CREATE TABLE invoices (id TEXT PRIMARY KEY)');
    machine.start();
    await flush();
    const before = storedMachine(storage);
    const changes: string[] = [];
    machine.subscribe(({ snapshot }) => changes.push(String(snapshot.value)));
    events.length = 0;

    inRolledBackTransaction(storage, () => {
      storage.sql.exec("INSERT INTO invoices VALUES ('first')");
      machine.send({ type: 'ACTIVATE' });
    });

    expect(rows(storage, 'invoices')).toEqual([]);
    expect(storedMachine(storage)).toEqual(before);

    await flush();
    expect(machine.snapshot?.value).toBe('trial');
    expect(changes).toEqual([]);
    expect(events.map((event) => event.type)).toEqual(['rolled_back']);

    expect(machine.send({ type: 'RENEW' }).accepted).toBe(false);
    expect(machine.send({ type: 'ACTIVATE' }).accepted).toBe(true);
    expect(storedMachine(storage)).toMatchObject({ revision: 2 });
  });

  it("starts from the stored state after the caller's asynchronous transaction rolls back", async () => {
    const { storage, machine } = subscription();
    machine.start();

    await expect(
      storage.transaction(async () => {
        machine.send({ type: 'ACTIVATE' });
        throw new Error('invoice rejected');
      })
    ).rejects.toThrow('invoice rejected');

    expect(storedMachine(storage)).toMatchObject({ revision: 1 });
    expect(machine.send({ type: 'RENEW' }).accepted).toBe(false);
    expect(machine.send({ type: 'ACTIVATE' }).accepted).toBe(true);
  });

  it('applies an event sent in the same turn as a rollback to the stored state', () => {
    const { storage, machine } = subscription();
    machine.start();

    inRolledBackTransaction(storage, () => {
      machine.send({ type: 'ACTIVATE' });
    });

    const sent = machine.send({ type: 'CANCEL', reason: 'moved' });

    expect(sent.snapshot.value).toBe('cancelled');
    expect(sent.snapshot.context.reason).toBeUndefined();
    expect(storedMachine(storage)).toMatchObject({ revision: 2 });
  });

  it('answers an event the stored state accepts after a rollback left memory ahead', () => {
    const { storage, machine } = subscription();
    machine.start();

    inRolledBackTransaction(storage, () => {
      machine.send({ type: 'ACTIVATE' });
    });

    const sent = machine.send({ type: 'ACTIVATE' });

    expect(sent.accepted).toBe(true);
    expect(sent.snapshot.value).toBe('active');
    expect(storedMachine(storage)).toMatchObject({ revision: 2 });
  });

  it('starts the machine when the start before it in the same turn was rolled back', () => {
    const { storage, machine } = subscription();

    inRolledBackTransaction(storage, () => {
      machine.start();
    });

    expect(machine.start().value).toBe('trial');
    expect(rows(storage, 'durability_machines')).toHaveLength(1);
    expect(machine.send({ type: 'ACTIVATE' }).accepted).toBe(true);
  });

  it('refuses an event as not started when the start before it in the same turn was rolled back', async () => {
    const { storage, machine, events } = subscription();

    inRolledBackTransaction(storage, () => {
      machine.start();
    });

    expect(() => machine.send({ type: 'ACTIVATE' })).toThrow(
      MachineNotStartedError
    );

    await flush();
    expect(events.map((event) => event.type)).toEqual(['rolled_back']);
  });

  it('tells subscribers of the change that stands when a later one in the same turn rolls back', async () => {
    const { storage, machine } = subscription();
    machine.start();
    await flush();
    const changes: string[] = [];
    machine.subscribe(({ snapshot }) => changes.push(String(snapshot.value)));

    machine.send({ type: 'ACTIVATE' });

    inRolledBackTransaction(storage, () => {
      machine.send({ type: 'CANCEL' });
    });

    await flush();

    expect(changes).toEqual(['active']);
    expect(machine.snapshot?.value).toBe('active');
  });

  it('tells subscribers each committed change with its event, once it stands', async () => {
    const { machine } = subscription();
    const changes: Array<[unknown, unknown, unknown, unknown]> = [];

    const unsubscribe = machine.subscribe(
      ({ key, previous, snapshot, event }) =>
        changes.push([key, previous?.value, snapshot.value, event])
    );

    machine.start();
    machine.send({ type: 'ACTIVATE' });
    expect(changes).toEqual([]);

    await flush();
    expect(changes).toEqual([
      [undefined, undefined, 'trial', undefined],
      [undefined, 'trial', 'active', 'ACTIVATE'],
    ]);

    unsubscribe();
    machine.send({ type: 'CANCEL' });
    await flush();
    expect(changes).toHaveLength(2);
  });

  it('emits a lifecycle event for each transition with its states and event', async () => {
    const { machine, events } = subscription();
    machine.start();
    machine.send({ type: 'ACTIVATE' });
    machine.send({ type: 'CANCEL' });
    expect(events).toEqual([]);

    await flush();

    expect(events).toEqual([
      {
        entityKind: 'machine',
        type: 'started',
        state: 'trial',
        timestamp: start,
      },
      {
        entityKind: 'machine',
        type: 'transition',
        event: 'ACTIVATE',
        from: 'trial',
        to: 'active',
        timestamp: start,
      },
      {
        entityKind: 'machine',
        type: 'transition',
        event: 'CANCEL',
        from: 'active',
        to: 'cancelled',
        timestamp: start,
      },
      { entityKind: 'machine', type: 'done', timestamp: start },
    ]);
  });

  it('applies raised events and eventless transitions in the same commit', () => {
    const storage = new FakeStorage();

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: createMachine({
        id: 'ticket',
        initial: 'new',
        states: {
          new: {
            on: {
              TRIAGE: (_, enqueue) => {
                enqueue.raise({ type: 'ASSIGN' });
              },
              ASSIGN: { target: 'assigned' },
            },
          },
          assigned: { always: { target: 'working' } },
          working: {},
        },
      }),
    });

    machine.start();
    const writes = countWrites(storage);
    machine.send({ type: 'TRIAGE' });

    expect(machine.snapshot?.value).toBe('working');
    expect(storedSnapshot(storage)).toMatchObject({ value: 'working' });
    expect(writes.rows()).toEqual({ durability_machines: 1 });
  });

  it('runs a machine with parallel states', () => {
    const storage = new FakeStorage();

    const build = () =>
      new DurabilityMachine({
        context: contextFor(storage),
        machine: createMachine({
          id: 'document',
          type: 'parallel',
          states: {
            text: {
              initial: 'draft',
              states: {
                draft: { on: { SUBMIT: { target: 'final' } } },
                final: {},
              },
            },
            layout: {
              initial: 'draft',
              states: {
                draft: { on: { APPROVE: { target: 'approved' } } },
                approved: {},
              },
            },
          },
        }),
      });

    const machine = build();
    machine.start();
    machine.send({ type: 'APPROVE' });

    const restored = build();
    restored.send({ type: 'SUBMIT' });

    expect(restored.snapshot?.value).toEqual({
      text: 'final',
      layout: 'approved',
    });
  });

  it('returns to the child a history state remembers after an eviction', () => {
    const storage = new FakeStorage();

    const wizardMachine = createMachine({
      id: 'wizard',
      initial: 'steps',
      states: {
        steps: {
          initial: 'address',
          states: {
            address: { on: { NEXT: { target: 'payment' } } },
            payment: {},
            last: { type: 'history', target: 'address' },
          },
          on: { PAUSE: { target: 'paused' } },
        },
        paused: { on: { RESUME: { target: 'steps.last' } } },
      },
    });

    const first = new DurabilityMachine({
      context: contextFor(storage),
      machine: wizardMachine,
    });

    first.start();
    first.send({ type: 'NEXT' });
    first.send({ type: 'PAUSE' });
    evict();

    const next = new DurabilityMachine({
      context: contextFor(storage),
      machine: wizardMachine,
    });

    expect(next.snapshot?.value).toBe('paused');
    expect(next.send({ type: 'RESUME' }).snapshot.value).toEqual({
      steps: 'payment',
    });
  });
});

describe('actions', () => {
  const reviewMachine = setup({
    actions: {
      record: (_entry: string): void => undefined,
      notify: (_reviewer: string): void => undefined,
    },
  }).createMachine({
    id: 'review',
    initial: 'open',
    states: {
      open: {
        on: {
          CLOSE: ({ actions }, enqueue) => {
            enqueue(actions.record, 'closing');
            enqueue(actions.notify, 'author');

            return { target: 'closed' };
          },
        },
      },
      closed: {},
    },
  });

  const withActions = (
    actions: {
      record?: (entry: string) => void;
      notify?: (reviewer: string) => void;
    },
    storage = new FakeStorage()
  ) => {
    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: reviewMachine.provide({ actions }),
    });

    machine.start();

    return { storage, machine };
  };

  const auditTable = (storage: FakeStorage) => {
    storage.sql.exec('CREATE TABLE audit (entry TEXT)');

    return (entry: string) => {
      storage.sql.exec('INSERT INTO audit VALUES (?)', entry);
    };
  };

  it('commits what an action writes with its transition', () => {
    const storage = new FakeStorage();
    const record = auditTable(storage);
    const { machine } = withActions({ record }, storage);

    machine.send({ type: 'CLOSE' });

    expect(rows(storage, 'audit')).toEqual([{ entry: 'closing' }]);
    expect(storedSnapshot(storage)).toMatchObject({ value: 'closed' });
  });

  it("rolls back what an action wrote when the caller's transaction rolls back", () => {
    const storage = new FakeStorage();
    const record = auditTable(storage);
    const { machine } = withActions({ record }, storage);

    inRolledBackTransaction(storage, () => {
      machine.send({ type: 'CLOSE' });
    });

    expect(rows(storage, 'audit')).toEqual([]);
    expect(storedMachine(storage)).toMatchObject({ revision: 1 });
  });

  it('rolls the step back with what the actions before it wrote when an action throws', () => {
    const storage = new FakeStorage();
    const record = auditTable(storage);

    const { machine } = withActions(
      {
        record,
        notify: () => {
          throw new Error('notify failed');
        },
      },
      storage
    );

    expect(() => machine.send({ type: 'CLOSE' })).toThrow('notify failed');
    expect(rows(storage, 'audit')).toEqual([]);
    expect(machine.snapshot?.value).toBe('open');
    expect(storedMachine(storage)).toMatchObject({ revision: 1 });
  });

  it('rolls back what a transition function wrote when an action of the transition throws', () => {
    const storage = new FakeStorage();
    const record = auditTable(storage);

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: createMachine({
        id: 'review',
        schemas: { context: types<{ notes: number }>() },
        initial: 'open',
        context: { notes: 0 },
        states: {
          open: {
            on: {
              CLOSE: (_, enqueue) => {
                record('transition');
                enqueue(() => {
                  throw new Error('closing failed');
                });

                return { target: 'closed', context: { notes: 1 } };
              },
            },
          },
          closed: {},
        },
      }),
    });

    machine.start();

    expect(() => machine.send({ type: 'CLOSE' })).toThrow('closing failed');
    expect(rows(storage, 'audit')).toEqual([]);
    expect(machine.snapshot?.value).toBe('open');
    expect(machine.snapshot?.context.notes).toBe(0);
  });

  it('runs the actions of the stored state, not of one a rollback left in memory', () => {
    const storage = new FakeStorage();
    const pinged: string[] = [];

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: createMachine({
        id: 'review',
        initial: 'open',
        states: {
          open: {
            on: {
              CLOSE: { target: 'closed' },
              PING: (_, enqueue) => {
                enqueue(() => pinged.push('open'));
              },
            },
          },
          closed: {
            on: {
              PING: (_, enqueue) => {
                enqueue(() => pinged.push('closed'));
              },
            },
          },
        },
      }),
    });

    machine.start();

    inRolledBackTransaction(storage, () => {
      machine.send({ type: 'CLOSE' });
    });

    machine.send({ type: 'PING' });

    expect(pinged).toEqual(['open']);
  });

  it('carries out the actions a transition function enqueues with the context it computed', () => {
    const storage = new FakeStorage();
    const noted: number[] = [];

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: setup({
        actions: {
          note: (count: number) => {
            noted.push(count);
          },
        },
      }).createMachine({
        id: 'counter',
        schemas: { context: types<{ count: number }>() },
        initial: 'counting',
        context: { count: 0 },
        states: {
          counting: {
            on: {
              ADD: ({ actions, context }, enqueue) => {
                const count = context.count + 2;
                enqueue(actions.note, count);

                return { context: { count } };
              },
            },
          },
        },
      }),
    });

    machine.start();
    machine.send({ type: 'ADD' });

    expect(machine.snapshot?.context.count).toBe(2);
    expect(noted).toEqual([2]);
    expect(storedSnapshot(storage)).toMatchObject({ context: { count: 2 } });
  });

  it('fails the event when something else writes the snapshot row during its step', () => {
    const storage = new FakeStorage();

    const { machine } = withActions(
      {
        record: () => {
          storage.sql.exec(
            'UPDATE durability_machines SET revision = revision + 1'
          );
        },
      },
      storage
    );

    expect(() => machine.send({ type: 'CLOSE' })).toThrow(
      new MachineSnapshotError(
        'The stored snapshot of machine "review" changed outside this helper'
      )
    );
    expect(machine.snapshot?.value).toBe('open');
    expect(storedMachine(storage)).toMatchObject({ revision: 1 });
  });

  it('refuses an event sent from a transition function', () => {
    const refused: unknown[] = [];

    const machine: DurabilityMachine<ReturnType<typeof createMachine>> =
      new DurabilityMachine({
        context: contextFor(new FakeStorage()),
        machine: createMachine({
          id: 'review',
          initial: 'open',
          states: {
            open: {
              on: {
                CLOSE: () => {
                  try {
                    machine.send({ type: 'CLOSE' });
                  } catch (error) {
                    refused.push(error);
                  }

                  return { target: 'closed' };
                },
              },
            },
            closed: {},
          },
        }),
      });

    machine.start();
    machine.send({ type: 'CLOSE' });

    expect(refused.length).toBeGreaterThan(0);
    expect(refused[0]).toBeInstanceOf(MachineTransitionInProgressError);
    expect(machine.snapshot?.value).toBe('closed');
  });

  it('refuses an event sent from an action', () => {
    const refused: unknown[] = [];

    const { machine } = withActions({
      record: () => {
        try {
          machine.send({ type: 'CLOSE' });
        } catch (error) {
          refused.push(error);
        }
      },
    });

    machine.send({ type: 'CLOSE' });

    expect(refused).toHaveLength(1);
    expect(refused[0]).toBeInstanceOf(MachineTransitionInProgressError);
    expect(machine.snapshot?.value).toBe('closed');
  });

  it('refuses to start or delete an instance from an action', () => {
    expect.assertions(4);

    const { machine } = withActions({
      record: () => {
        expect(() => machine.instance('draft').start()).toThrow(
          MachineTransitionInProgressError
        );
        expect(() => machine.instance('archived').delete()).toThrow(
          MachineTransitionInProgressError
        );
      },
    });

    machine.instance('archived').start();
    machine.send({ type: 'CLOSE' });

    expect(machine.keys()).toEqual(['archived']);
    expect(machine.snapshot?.value).toBe('closed');
  });

  it('observes a rejected action promise even when the caller handles MachineActionError', async () => {
    const { machine } = withActions({
      notify: async () => {
        throw new Error('async failure');
      },
    });

    expect(() => machine.send({ type: 'CLOSE' })).toThrow(MachineActionError);
    await flush();
    expect(machine.snapshot?.value).toBe('open');
  });

  it('rejects an action that returns a promise and writes nothing', () => {
    const { storage, machine } = withActions({
      notify: async () => undefined,
    });

    expect(() => machine.send({ type: 'CLOSE' })).toThrow(
      new MachineActionError(
        `The action "notify" returned a promise; an action runs inside the transition's commit and must be synchronous`
      )
    );
    expect(machine.snapshot?.value).toBe('open');
    expect(storedMachine(storage)).toMatchObject({ revision: 1 });
  });

  it('fails the event when the context is not JSON and writes nothing', () => {
    const storage = new FakeStorage();

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: createMachine({
        id: 'order',
        schemas: { context: types<{ placedAt?: Date }>() },
        initial: 'open',
        context: {},
        states: {
          open: {
            on: { PLACE: () => ({ context: { placedAt: new Date() } }) },
          },
        },
      }),
    });

    machine.start();

    expect(() => machine.send({ type: 'PLACE' })).toThrow('Invalid JSON value');
    expect(machine.snapshot?.context.placedAt).toBeUndefined();
    expect(storedMachine(storage)).toMatchObject({ revision: 1 });
  });
});

describe('idempotency keys', () => {
  let keys: Array<[action: string, key: string]> = [];
  let lastBuiltMachine: { idempotencyKey: () => string } | undefined;

  const recordKey = (action: string) => () => {
    keys.push([action, lastBuiltMachine!.idempotencyKey()]);
  };

  const letterMachine = createMachine({
    id: 'letter',
    initial: 'draft',
    states: {
      draft: {
        on: {
          SEND: (_, enqueue) => {
            enqueue(recordKey('sent'));
            enqueue(recordKey('logged'));

            return { target: 'sent' };
          },
        },
      },
      sent: {
        on: {
          RECALL: (_, enqueue) => {
            enqueue(recordKey('sent'));

            return { target: 'draft' };
          },
        },
      },
    },
  });

  const letters = (storage: FakeStorage) => {
    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: letterMachine,
    });

    lastBuiltMachine = machine;

    return machine;
  };

  beforeEach(() => {
    keys = [];
    lastBuiltMachine = undefined;
  });

  const nextTransitionIndex = (storage: FakeStorage, key?: string) =>
    Number(storedMachine(storage, key)?.['transition_index']);

  const startId = (storage: FakeStorage, key?: string) =>
    String(storedMachine(storage, key)?.['start_id']);

  it("gives each action the machine's id, the start id, the transition index and the effect index", () => {
    const storage = new FakeStorage();
    const machine = letters(storage);
    machine.start();
    const index = nextTransitionIndex(storage);
    const start = startId(storage);

    machine.send({ type: 'SEND' });
    machine.send({ type: 'RECALL' });

    expect(start).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys).toEqual([
      ['sent', `letter:${start}:${index}:0`],
      ['logged', `letter:${start}:${index}:1`],
      ['sent', `letter:${start}:${index + 1}:0`],
    ]);
  });

  it('puts the instance key after the machine id for a keyed instance', () => {
    const storage = new FakeStorage();
    const draft = letters(storage).instance('to-the-editor');
    draft.start();
    const index = nextTransitionIndex(storage, 'to-the-editor');
    const start = startId(storage, 'to-the-editor');

    draft.send({ type: 'SEND' });

    expect(keys[0]).toEqual([
      'sent',
      `letter/to-the-editor:${start}:${index}:0`,
    ]);
  });

  it('gives an instance started again under a deleted key, in the same millisecond, keys the earlier one did not have', async () => {
    const storage = new FakeStorage();
    const machine = letters(storage);
    const draft = machine.instance('to-the-editor');

    draft.start();
    draft.send({ type: 'SEND' });
    draft.delete();
    await flush();
    draft.start();
    draft.send({ type: 'SEND' });

    const issued = keys.map(([, key]) => key);
    expect(issued).toHaveLength(4);
    expect(new Set(issued).size).toBe(4);
  });

  it('keeps the start id of the stored instance after an eviction and after a rolled-back deletion and start', async () => {
    const storage = new FakeStorage();
    const draft = letters(storage).instance('to-the-editor');
    draft.start();
    const start = startId(storage, 'to-the-editor');
    evict();

    const restored = letters(storage).instance('to-the-editor');

    inRolledBackTransaction(storage, () => {
      restored.delete();
      restored.start();
      restored.send({ type: 'SEND' });
    });

    await flush();
    keys = [];
    restored.send({ type: 'SEND' });

    expect(startId(storage, 'to-the-editor')).toBe(start);
    expect(keys[0]?.[1]).toMatch(`letter/to-the-editor:${start}:`);
  });

  it('gives the transitions after an eviction keys the earlier ones did not have', () => {
    const storage = new FakeStorage();
    const machine = letters(storage);
    machine.start();
    machine.send({ type: 'SEND' });
    machine.send({ type: 'RECALL' });
    evict();

    const next = letters(storage);
    next.send({ type: 'SEND' });
    next.send({ type: 'RECALL' });

    const issued = keys.map(([, key]) => key);
    expect(issued).toHaveLength(6);
    expect(new Set(issued).size).toBe(6);
  });

  it('refuses to give a key outside an action', () => {
    const machine = letters(new FakeStorage());
    machine.start();

    expect(() => machine.idempotencyKey()).toThrow(
      new TypeError(
        'An idempotency key belongs to an action of the machine, and none is running'
      )
    );
  });
});

describe('named actions', () => {
  const parcelMachine = setup({
    actions: {
      // SAFETY: the action returns a promise, which XState's types forbid,
      // so that the helper refuses it and names it in its message.
      deliver: (async (_address: string) => undefined) as (
        address: string
      ) => void,
    },
  }).createMachine({
    id: 'parcel',
    initial: 'packed',
    states: {
      packed: {
        on: {
          SHIP: ({ actions }, enqueue) => {
            enqueue(actions.deliver, 'front door');

            return { target: 'shipped' };
          },
        },
      },
      shipped: {},
    },
  });

  const ship = (machine: typeof parcelMachine) => {
    const parcel = new DurabilityMachine({
      context: contextFor(new FakeStorage()),
      machine,
    });

    parcel.start();

    return () => parcel.send({ type: 'SHIP' });
  };

  it('runs the action setup() declares, as an effect named after its function', () => {
    expect(ship(parcelMachine)).toThrow(
      new MachineActionError(
        `The action "deliver" returned a promise; an action runs inside the transition's commit and must be synchronous`
      )
    );
  });

  it('runs the implementation provide() gives in place of the one setup() declared', () => {
    const delivered: string[] = [];

    const provided = parcelMachine.provide({
      actions: {
        deliver: (address: string) => {
          delivered.push(address);
        },
      },
    });

    expect(ship(provided)().snapshot.value).toBe('shipped');
    expect(delivered).toEqual(['front door']);
  });

  it('names the effect of a provided action after the function that implements it', () => {
    const leaveWithNeighbour = async (_address: string) => undefined;

    const inline = parcelMachine.provide({
      actions: { deliver: async (_address: string) => undefined },
    });

    const named = parcelMachine.provide({
      actions: { deliver: leaveWithNeighbour },
    });

    expect(ship(inline)).toThrow('The action "deliver" returned a promise');
    expect(ship(named)).toThrow(
      'The action "leaveWithNeighbour" returned a promise'
    );
  });
});

describe('what a durable machine does not support', () => {
  it('rejects an emitted event and writes nothing', () => {
    const storage = new FakeStorage();

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: createMachine({
        id: 'job',
        initial: 'queued',
        states: {
          queued: {
            on: {
              RUN: (_, enqueue) => {
                enqueue.emit({ type: 'noticed' });

                return { target: 'running' };
              },
            },
          },
          running: {},
        },
      }),
    });

    machine.start();

    expect(() => machine.send({ type: 'RUN' })).toThrow(
      new MachineUnsupportedError(
        'The machine emitted "noticed", which a durable machine has no listener for; use subscribe() or stage a message in an outbox'
      )
    );
    expect(machine.snapshot?.value).toBe('queued');
    expect(storedMachine(storage)).toMatchObject({ revision: 1 });
  });

  it.each([
    [
      'a child machine',
      createMachine({ id: 'step', initial: 'idle', states: { idle: {} } }),
    ],
    [
      'an observable',
      createObservableLogic(() => ({
        subscribe: () => ({ unsubscribe: () => undefined }),
      })),
    ],
    ['step logic', createStepLogic({ context: { steps: 0 }, run: () => ({}) })],
  ])(
    'rejects %s as an invoked actor when its state is entered',
    (_name, logic: AnyActorLogic) => {
      const storage = new FakeStorage();

      const machine = new DurabilityMachine({
        context: contextFor(storage),
        machine: createMachine({
          id: 'job',
          initial: 'queued',
          states: {
            queued: { on: { RUN: { target: 'running' } } },
            running: { invoke: { src: logic } },
          },
        }),
      });

      machine.start();

      expect(() => machine.send({ type: 'RUN' })).toThrow(
        new MachineUnsupportedError(
          'The actor "job.running:0" is not made with createAsyncLogic or createCallbackLogic, the only kinds a durable machine runs'
        )
      );
      expect(machine.snapshot?.value).toBe('queued');
      expect(storedMachine(storage)).toMatchObject({ revision: 1 });
    }
  );

  it('rejects a spawned child machine', () => {
    const machine = new DurabilityMachine({
      context: contextFor(new FakeStorage()),
      machine: createMachine({
        id: 'job',
        initial: 'queued',
        states: {
          queued: {
            on: {
              RUN: (_, enqueue) => {
                enqueue.spawn(
                  createMachine({
                    id: 'step',
                    initial: 'idle',
                    states: { idle: {} },
                  }),
                  { id: 'step' }
                );

                return { target: 'running' };
              },
            },
          },
          running: {},
        },
      }),
    });

    machine.start();

    expect(() => machine.send({ type: 'RUN' })).toThrow(
      MachineUnsupportedError
    );
    expect(machine.snapshot?.value).toBe('queued');
  });
});

describe('construction', () => {
  const context = () => contextFor(new FakeStorage());

  it('requires an XState machine', () => {
    expect(() =>
      Reflect.construct(DurabilityMachine, [
        { context: context(), machine: {} },
      ])
    ).toThrow(new TypeError('DurabilityMachine requires an XState machine'));
  });

  it('validates the channel, the done option and the inspector', () => {
    const base = { machine: subscriptionMachine };

    expect(
      () => new DurabilityMachine({ ...base, context: context(), channel: '' })
    ).toThrow(
      new TypeError('DurabilityMachine channel must be a non-empty string')
    );
    expect(() =>
      Reflect.construct(DurabilityMachine, [
        { ...base, context: context(), destroyOnDone: 'now' },
      ])
    ).toThrow(
      'Invalid type: Expected ("afterDeliveries" | "discardDeliveries") but received "now"'
    );
    expect(
      () =>
        new DurabilityMachine({
          ...base,
          context: context(),
          inspect: JSON.parse('"console"'),
        })
    ).toThrow('Expected a function');
  });

  it('attaches to a shared scheduler, whose alarm runs its due work', async () => {
    const storage = new FakeStorage();
    const scheduler = new DurabilityScheduler({ context: contextFor(storage) });

    const machine = new DurabilityMachine({
      scheduler,
      machine: createMachine({
        id: 'invoice',
        initial: 'open',
        states: {
          open: { after: { 60_000: { target: 'overdue' } } },
          overdue: {},
        },
      }),
    });

    machine.start();
    await flush();
    vi.setSystemTime(start + 60_000);
    await scheduler.alarm();

    expect(machine.snapshot?.value).toBe('overdue');
  });

  it('keeps helpers on different channels apart and rejects a second on one', () => {
    const storage = new FakeStorage();
    const shared = contextFor(storage);

    const app = new DurabilityMachine({
      context: shared,
      machine: subscriptionMachine,
    });

    const library = new DurabilityMachine({
      context: shared,
      channel: 'library',
      machine: subscriptionMachine,
    });

    app.start();
    app.send({ type: 'ACTIVATE' });
    library.start();

    expect(app.snapshot?.value).toBe('active');
    expect(library.snapshot?.value).toBe('trial');
    expect(
      () =>
        new DurabilityMachine({
          context: shared,
          channel: 'library',
          machine: subscriptionMachine,
        })
    ).toThrow(
      'DurabilityMachine for channel "library" is already attached to this scheduler'
    );
  });

  it('removes its tables with migrate(null) and creates them again', () => {
    const storage = new FakeStorage();
    subscription(storage);
    expect(
      storage.sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'durability_machine%' ORDER BY name"
        )
        .toArray()
    ).toEqual([
      { name: 'durability_machine_deletions' },
      { name: 'durability_machine_timers' },
      { name: 'durability_machines' },
    ]);

    const migration = DurabilityMachine.migrate(contextFor(storage), null);

    expect(migration.rolledBack).toEqual(['durability_0036_create_machines']);
    expect(
      storage.sql
        .exec(
          "SELECT name FROM sqlite_master WHERE name LIKE 'durability_machine%'"
        )
        .toArray()
    ).toEqual([]);

    const again = subscription(storage).machine;
    expect(again.start().value).toBe('trial');
  });
});

describe('snapshot serialization', () => {
  const active = {
    status: 'active',
    output: undefined,
    error: undefined,
  } as const;

  it.each([
    ['context', { ...active, context: new Date(0) }],
    ['output', { ...active, status: 'done', output: new Date(0) }],
    [
      'child input',
      {
        ...active,
        children: { job: { snapshot: { ...active, input: new Date(0) } } },
      },
    ],
  ] as const)('rejects a date in %s', (_, snapshot) => {
    expect(() => encodeSnapshot(snapshot)).toThrow('Invalid JSON value');
  });

  it('stores the name and message of an error in child input', () => {
    const child = { ...active, input: new Error('unavailable') };
    const snapshot = { ...active, children: { job: { snapshot: child } } };

    expect(JSON.parse(encodeSnapshot(snapshot).json)).toHaveProperty(
      'children.job.snapshot.input',
      { name: 'Error', message: 'unavailable' }
    );
  });
});

describe('snapshot versions', () => {
  const versionOne = createMachine({
    id: 'order',
    version: '1',
    schemas: { context: types<{ items: number }>() },
    initial: 'placed',
    context: { items: 2 },
    states: { placed: { on: { SHIP: { target: 'shipped' } } }, shipped: {} },
  });

  const versionTwo = {
    id: 'order',
    version: '2',
    schemas: { context: types<{ lines: number }>() },
    initial: 'accepted',
    context: { lines: 0 },
    states: { accepted: { on: { SHIP: { target: 'sent' } } }, sent: {} },
  } as const;

  const stored = () => {
    const storage = new FakeStorage();

    new DurabilityMachine({
      context: contextFor(storage),
      machine: versionOne,
    }).start();

    return storage;
  };

  it('restores a snapshot of another version through migrate and stores the new version on the next transition', () => {
    const storage = stored();

    const migrate = vi.fn((persisted: { value: string }) => ({
      ...persisted,
      value: 'accepted',
      context: { lines: 2 },
    }));

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: createMachine({ ...versionTwo, migrate }),
    });

    expect(machine.snapshot?.value).toBe('accepted');
    expect(machine.snapshot?.context).toEqual({ lines: 2 });
    expect(migrate).toHaveBeenCalledWith(
      expect.objectContaining({ value: 'placed', context: { items: 2 } }),
      '1'
    );
    expect(storedSnapshot(storage)).toMatchObject({
      machine: { id: 'order', version: '1' },
    });

    machine.send({ type: 'SHIP' });

    expect(storedSnapshot(storage)).toMatchObject({
      value: 'sent',
      context: { lines: 2 },
      machine: { id: 'order', version: '2' },
    });
  });

  const tracking = {
    id: 'tracking',
    initial: 'waiting',
    states: {
      waiting: {
        invoke: { id: 'watch', src: createCallbackLogic(() => undefined) },
        after: { 1000: { target: 'expired' } },
      },
      expired: {},
    },
  } as const;

  const pending = async () => {
    const storage = new FakeStorage();

    const first = new DurabilityMachine({
      context: contextFor(storage),
      machine: createMachine({ ...tracking, version: '1' }),
    });

    first.start();
    await flush();
    evict();

    return storage;
  };

  it.each(['timers', 'children'] as const)(
    'rejects a migration that removes pending %s without changing storage',
    async (field) => {
      const storage = await pending();
      const before = storedMachine(storage);
      const timers = rows(storage, 'durability_machine_timers');

      const next = new DurabilityMachine({
        context: contextFor(storage),
        machine: createMachine({
          ...tracking,
          version: '2',
          migrate: (snapshot) => ({
            ...snapshot,
            [field]: field === 'timers' ? [] : {},
          }),
        }),
      });

      expect(() => next.snapshot).toThrow(MachineSnapshotError);
      expect(storedMachine(storage)).toEqual(before);
      expect(rows(storage, 'durability_machine_timers')).toEqual(timers);
    }
  );

  it('rejects an in-place change to a pending delay even when the timer count is unchanged', async () => {
    const storage = await pending();

    const next = new DurabilityMachine({
      context: contextFor(storage),
      machine: createMachine({
        ...tracking,
        version: '2',
        migrate: (snapshot: { timers: [{ delay: number }] }) => {
          snapshot.timers[0].delay = 5_000;

          return snapshot;
        },
      }),
    });

    expect(() => next.snapshot).toThrow(
      expect.objectContaining({
        cause: expect.objectContaining({
          message: expect.stringContaining('must preserve pending timers'),
        }),
      })
    );
    expect(rows(storage, 'durability_machine_timers')).toMatchObject([
      { due_at: start + 1_000 },
    ]);
  });

  it('keeps the original deadline and live actor through a context migration', async () => {
    const storage = await pending();
    vi.setSystemTime(start + 500);

    const next = new DurabilityMachine({
      context: contextFor(storage),
      machine: createMachine({
        ...tracking,
        version: '2',
        migrate: (snapshot) => ({ ...snapshot, context: { migrated: true } }),
      }),
    });

    await flush();
    expect(next.snapshot?.context).toEqual({ migrated: true });
    expect(next.snapshot?.children['watch']?.getSnapshot().status).toBe(
      'active'
    );
    vi.setSystemTime(start + 1_000);
    await next.alarm();
    expect(next.snapshot?.value).toBe('expired');
    expect(rows(storage, 'durability_machine_timers')).toEqual([]);
    expect(storedMachine(storage)).toMatchObject({ live_work: 0 });
  });

  it('fails to load a snapshot of another version without migrate', () => {
    const machine = new DurabilityMachine({
      context: contextFor(stored()),
      machine: createMachine(versionTwo),
    });

    expect(() => machine.snapshot).toThrow(
      new MachineSnapshotError(
        'Machine "order" cannot restore its stored snapshot'
      )
    );
    expect(() => machine.snapshot).toThrow(
      expect.objectContaining({
        cause: expect.objectContaining({
          message: expect.stringContaining(
            "Persisted snapshot version '1' does not match machine version '2'"
          ),
        }),
      })
    );
  });

  it('fails to load a snapshot whose state the machine no longer has', () => {
    const machine = new DurabilityMachine({
      context: contextFor(stored()),
      machine: createMachine({ ...versionTwo, version: '1' }),
    });

    expect(() => machine.send({ type: 'SHIP' })).toThrow(
      new MachineSnapshotError(
        'Machine "order" cannot restore its stored snapshot'
      )
    );
    expect(() => machine.snapshot).toThrow(
      expect.objectContaining({
        cause: expect.objectContaining({
          message: expect.stringContaining(
            "references state 'placed' which does not exist"
          ),
        }),
      })
    );
  });
});

describe('inspection', () => {
  const inspected = () => {
    const storage = new FakeStorage();
    const events: InspectionEvent[] = [];

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: subscriptionMachine,
      inspect: (event) => {
        events.push(event);
      },
    });

    const transitions = () =>
      events.flatMap((event) =>
        event.type === '@xstate.transition' ? [event.event.type] : []
      );

    return { storage, machine, events, transitions };
  };

  it("hands over XState's events of a committed transition once the commit stands", async () => {
    const { machine, events, transitions } = inspected();
    machine.start();
    await flush();
    events.length = 0;

    machine.send({ type: 'ACTIVATE' });
    expect(events).toEqual([]);

    await flush();
    expect(events.map((event) => event.type)).toEqual([
      '@xstate.actor',
      '@xstate.transition',
    ]);
    expect(transitions()).toEqual(['ACTIVATE']);
  });

  it('never hands over the events of a transition the caller rolled back', async () => {
    const { storage, machine, events, transitions } = inspected();
    machine.start();
    await flush();
    events.length = 0;

    inRolledBackTransaction(storage, () => {
      machine.send({ type: 'ACTIVATE' });
    });

    await flush();
    expect(transitions()).toEqual([]);
    // Only the actor of the stored snapshot, read again after the rollback.
    expect(events.map((event) => event.type)).toEqual(['@xstate.actor']);
  });

  it('hands over the events of a refused event', async () => {
    const { machine, transitions } = inspected();
    machine.start();
    await flush();

    expect(machine.send({ type: 'RENEW' }).accepted).toBe(false);
    await flush();

    expect(transitions()).toEqual(['xstate.init', 'RENEW']);
  });
});
