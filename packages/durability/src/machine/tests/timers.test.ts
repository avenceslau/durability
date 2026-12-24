import { createAsyncLogic, createMachine, types } from 'xstate';
import { describe, expect, it, vi } from 'vitest';
import { contextFor, FakeStorage } from '../../test-fakes';
import { DurabilityMachine, type DurabilityMachineEvent } from '../public';
import {
  advance,
  countWrites,
  deferred,
  evict,
  flush,
  inRolledBackTransaction,
  minute,
  rows,
  start,
  storedMachine,
  storedTimers,
  useFakeClockInEachTest,
} from './support';

useFakeClockInEachTest();

const remind = JSON.stringify({
  event: {
    type: 'xstate.after',
    delay: 'remind',
    stateId: 'invitation.pending',
  },
});

const expire = JSON.stringify({
  event: {
    type: 'xstate.after',
    delay: 'expire',
    stateId: 'invitation.pending',
  },
});

const invitationMachine = createMachine({
  id: 'invitation',
  schemas: { context: types<{ reminders: number }>() },
  delays: {
    remind: ({ context }) => (context.reminders + 1) * minute,
    expire: 10 * minute,
  },
  context: { reminders: 0 },
  initial: 'pending',
  states: {
    pending: {
      after: {
        remind: ({ context }) => {
          if (context.reminders >= 2) {
            return undefined;
          }

          return {
            target: 'pending',
            reenter: true,
            context: { reminders: context.reminders + 1 },
          };
        },
        expire: { target: 'expired' },
      },
      on: {
        ACCEPT: { target: 'accepted' },
        DECLINE: { target: 'declined' },
      },
    },
    accepted: {},
    declined: {},
    expired: {},
  },
});

const invitation = (
  storage = new FakeStorage(),
  options: { liveTimers?: boolean } = {}
) => {
  const events: DurabilityMachineEvent[] = [];

  const machine = new DurabilityMachine({
    context: contextFor(storage),
    ...options,
    machine: invitationMachine,
    onLifecycleEvent: (event) => {
      events.push(event);
    },
  });

  return { storage, machine, events };
};

const timerRows = (storage: FakeStorage) =>
  Object.fromEntries(
    rows(storage, 'durability_machine_timers').map((row) => [
      row['timer'],
      { occurrence: row['occurrence'], dueAt: row['due_at'] },
    ])
  );

describe('timed transitions', () => {
  it('stores a timer per `after` and arms the alarm in the commit that enters the state', () => {
    const { storage, machine } = invitation();
    const writes = countWrites(storage);

    machine.start();

    expect(
      storage.sql
        .exec('SELECT * FROM durability_machine_timers ORDER BY due_at')
        .toArray()
    ).toEqual([
      {
        channel: 'default',
        machine: '',
        source: 'invitation',
        timer: remind,
        occurrence: 0,
        due_at: start + minute,
      },
      {
        channel: 'default',
        machine: '',
        source: 'invitation',
        timer: expire,
        occurrence: 1,
        due_at: start + 10 * minute,
      },
    ]);
    expect(storage.alarmAt).toBe(start + minute);
    expect(writes.rows()).toEqual({
      durability_machines: 1,
      durability_machine_timers: 2,
    });
    expect(writes.setAlarms()).toBe(1);
  });

  it('deletes the timers in the commit that leaves the state and never fires them', async () => {
    const { storage, machine, events } = invitation();
    machine.start();
    await flush();
    const writes = countWrites(storage);

    machine.send({ type: 'ACCEPT' });

    expect(storedTimers(storage)).toEqual([]);
    expect(storage.alarmAt).toBeNull();
    expect(writes.rows()).toEqual({
      durability_machines: 1,
      durability_machine_timers: 2,
    });

    await advance(20 * minute);
    await machine.alarm();

    expect(machine.snapshot?.value).toBe('accepted');
    expect(storedMachine(storage)).toMatchObject({ revision: 2 });
    expect(events.map((event) => event.type)).not.toContain('timer_fired');
  });

  it('reschedules both timers on re-entry with new occurrences and the updated reminder delay', async () => {
    const { storage, machine, events } = invitation(new FakeStorage(), {
      liveTimers: true,
    });

    machine.start();

    await advance(minute - 1);
    expect(machine.snapshot?.context.reminders).toBe(0);

    await advance(1);
    expect(machine.snapshot?.context.reminders).toBe(1);

    expect(timerRows(storage)).toEqual({
      [remind]: { occurrence: 2, dueAt: start + minute + 2 * minute },
      [expire]: { occurrence: 3, dueAt: start + minute + 10 * minute },
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'timer_fired',
        timer: remind,
        accepted: true,
      })
    );

    await advance(2 * minute);
    expect(machine.snapshot?.context.reminders).toBe(2);
  });

  it('fires a delay longer than one in-memory timer can wait', async () => {
    const longestTimeoutMs = 2 ** 31 - 1;
    const retentionMs = 30 * 24 * 60 * minute;
    const storage = new FakeStorage();

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      liveTimers: true,
      machine: createMachine({
        id: 'record',
        initial: 'kept',
        states: {
          kept: { after: { [retentionMs]: { target: 'purged' } } },
          purged: {},
        },
      }),
    });

    machine.start();

    expect(storage.alarmAt).toBe(start + retentionMs);

    await advance(longestTimeoutMs);
    expect(machine.snapshot?.value).toBe('kept');

    await advance(retentionMs - longestTimeoutMs);
    expect(machine.snapshot?.value).toBe('purged');
  });

  it('deletes a fired timer XState no longer holds without rewriting the snapshot', async () => {
    const { storage, machine, events } = invitation();
    machine.start();
    await flush();

    const staleReminderOccurrence = 7;
    storage.sql.exec(
      'UPDATE durability_machine_timers SET occurrence = ? WHERE timer = ?',
      staleReminderOccurrence,
      remind
    );
    const writes = countWrites(storage);

    await advance(minute);
    await machine.alarm();

    expect(machine.snapshot?.context.reminders).toBe(0);
    expect(storedTimers(storage)).toEqual([expire]);
    expect(storedMachine(storage)?.['revision']).toBe(1);
    expect(writes.rows()).toEqual({ durability_machine_timers: 1 });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'timer_fired',
        timer: remind,
        accepted: false,
      })
    );
  });

  it('fires a timer that came due while the object was evicted from the alarm', async () => {
    const { storage, machine } = invitation();
    machine.start();
    await flush();
    evict();
    vi.setSystemTime(start + minute + 5_000);

    const woken = invitation(storage);
    await woken.machine.alarm();

    expect(woken.machine.snapshot?.context.reminders).toBe(1);
    expect(timerRows(storage)[expire]?.dueAt).toBe(
      start + minute + 5_000 + 10 * minute
    );
    expect(storage.alarmAt).toBe(start + minute + 5_000 + 2 * minute);
    expect(machine).not.toBe(woken.machine);
  });

  it('fires a due timer when a request wakes the object, and leaves one that is not due', async () => {
    const { storage, machine } = invitation();
    machine.start();
    await flush();
    evict();
    vi.setSystemTime(start + 30_000);

    const early = invitation(storage);
    await flush();
    expect(early.machine.snapshot?.context.reminders).toBe(0);
    expect(storedTimers(storage)).toEqual([remind, expire]);

    evict();
    vi.setSystemTime(start + minute);

    const due = invitation(storage);
    await flush();
    expect(due.machine.snapshot?.context.reminders).toBe(1);
    expect(machine).not.toBe(due.machine);
  });

  it("stores neither the state nor its timers when the caller's transaction rolls back", async () => {
    const { storage, machine } = invitation();

    inRolledBackTransaction(storage, () => {
      machine.start();
    });

    expect(rows(storage, 'durability_machines')).toEqual([]);
    expect(storedTimers(storage)).toEqual([]);
    expect(storage.alarmAt).toBeNull();

    await advance(20 * minute);
    await machine.alarm();
    expect(machine.snapshot).toBeUndefined();
  });

  it('reports a timer whose transition fails and fires it again 15 seconds later', async () => {
    const storage = new FakeStorage();
    let shouldFail = true;

    const record = () => {
      if (shouldFail) {
        throw new Error('record failed');
      }
    };

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: createMachine({
        id: 'report',
        initial: 'waiting',
        states: {
          waiting: {
            after: {
              1000: (_, enqueue) => {
                enqueue(record);

                return { target: 'sent' };
              },
            },
          },
          sent: {},
        },
      }),
    });

    const reported = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    machine.start();
    await advance(1_000);

    expect(machine.snapshot?.value).toBe('waiting');
    expect(reported).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'durability.machine.timer_failed' })
    );
    expect(rows(storage, 'durability_machine_timers')[0]).toMatchObject({
      due_at: start + 1_000 + 15_000,
    });

    shouldFail = false;
    await advance(15_000);
    await machine.alarm();

    expect(machine.snapshot?.value).toBe('sent');
    expect(storedTimers(storage)).toEqual([]);
  });

  it('gives duration strings their due time', () => {
    const storage = new FakeStorage();

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: createMachine({
        id: 'letter',
        initial: 'drafting',
        states: {
          drafting: {
            after: { '1s': { target: 'saved' } },
            timeout: '5s',
            onTimeout: { target: 'abandoned' },
          },
          saved: {},
          abandoned: {},
        },
      }),
    });

    machine.start();

    expect(timerRows(storage)).toEqual({
      [JSON.stringify({
        event: {
          type: 'xstate.after',
          delay: '1s',
          stateId: 'letter.drafting',
        },
      })]: { occurrence: 0, dueAt: start + 1_000 },
      [JSON.stringify({
        event: { type: 'xstate.timeout.state', stateId: 'letter.drafting' },
      })]: { occurrence: 1, dueAt: start + 5_000 },
    });
  });

  it('announces scheduled, cancelled and fired timers', async () => {
    const { machine, events } = invitation(new FakeStorage(), {
      liveTimers: true,
    });

    machine.start();
    await flush();

    expect(events).toEqual([
      expect.objectContaining({ type: 'started' }),
      expect.objectContaining({
        type: 'timer_scheduled',
        timer: remind,
        dueAt: start + minute,
      }),
      expect.objectContaining({
        type: 'timer_scheduled',
        timer: expire,
        dueAt: start + 10 * minute,
      }),
    ]);

    events.length = 0;
    await advance(minute);

    expect(events.map((event) => event.type)).toEqual([
      'timer_fired',
      'transition',
      'timer_cancelled',
      'timer_scheduled',
      'timer_scheduled',
    ]);
    expect(events[0]).toMatchObject({ timer: remind, accepted: true });
    expect(events[2]).toMatchObject({ timer: expire });
  });
});

describe('timeouts', () => {
  it('keeps a state timeout as a timer and takes `onTimeout` after an eviction', async () => {
    const storage = new FakeStorage();

    const ticket = () =>
      new DurabilityMachine({
        context: contextFor(storage),
        machine: createMachine({
          id: 'ticket',
          initial: 'review',
          states: {
            review: {
              timeout: 5 * minute,
              onTimeout: { target: 'escalated' },
              on: { APPROVE: { target: 'approved' } },
            },
            approved: {},
            escalated: {},
          },
        }),
      });

    ticket().start();
    await flush();

    expect(timerRows(storage)).toEqual({
      [JSON.stringify({
        event: { type: 'xstate.timeout.state', stateId: 'ticket.review' },
      })]: { occurrence: 0, dueAt: start + 5 * minute },
    });

    evict();
    vi.setSystemTime(start + 5 * minute);
    const woken = ticket();
    await woken.alarm();

    expect(woken.snapshot?.value).toBe('escalated');
    expect(storedTimers(storage)).toEqual([]);
  });

  it('keeps an invocation timeout as a timer and takes `onTimeout` after an eviction', async () => {
    const storage = new FakeStorage();
    const run = vi.fn(() => deferred<string>().promise);

    const order = () =>
      new DurabilityMachine({
        context: contextFor(storage),
        machine: createMachine({
          id: 'order',
          initial: 'charging',
          states: {
            charging: {
              invoke: {
                id: 'charge',
                src: createAsyncLogic({ run }),
                timeout: 30_000,
                onTimeout: { target: 'timedOut' },
                onDone: { target: 'paid' },
              },
            },
            paid: {},
            timedOut: {},
          },
        }),
      });

    order().start();
    await flush();

    expect(run).toHaveBeenCalledTimes(1);
    expect(timerRows(storage)).toEqual({
      [JSON.stringify({
        event: { type: 'xstate.timeout.actor', actorId: 'charge' },
      })]: { occurrence: 0, dueAt: start + 30_000 },
    });

    evict();
    vi.setSystemTime(start + 30_000);
    const woken = order();
    await flush();

    expect(woken.snapshot?.value).toBe('timedOut');
    expect(run).toHaveBeenCalledTimes(1);
    expect(storedTimers(storage)).toEqual([]);
  });
});

describe('delayed events raised by the machine', () => {
  const jobMachine = createMachine({
    id: 'job',
    schemas: {
      context: types<{ attempts: number }>(),
      events: {
        PLAN: types<{}>(),
        PLAN_UNNAMED: types<{}>(),
        UNPLAN: types<{}>(),
        HOLD: types<{}>(),
        RUN: types<{ attempts: number }>(),
      },
    },
    context: { attempts: 0 },
    initial: 'idle',
    on: {
      RUN: ({ event }) => ({
        target: '.running',
        context: { attempts: event.attempts },
      }),
    },
    states: {
      idle: {
        on: {
          PLAN: (_, enqueue) => {
            enqueue.raise(
              { type: 'RUN', attempts: 3 },
              { delay: 5_000, id: 'planned' }
            );
          },
          PLAN_UNNAMED: (_, enqueue) => {
            enqueue.raise({ type: 'RUN', attempts: 4 }, { delay: 5_000 });
          },
          UNPLAN: (_, enqueue) => {
            enqueue.cancel('planned');
          },
          HOLD: { target: 'held' },
        },
      },
      held: {},
      running: {},
    },
  });

  const job = (storage: FakeStorage) =>
    new DurabilityMachine({
      context: contextFor(storage),
      machine: jobMachine,
    });

  it('stores the event under its id and delivers it when due, also in another state', async () => {
    const storage = new FakeStorage();
    const machine = job(storage);
    machine.start();
    machine.send({ type: 'PLAN' });

    expect(rows(storage, 'durability_machine_timers')).toEqual([
      {
        channel: 'default',
        machine: '',
        source: 'job',
        timer: '{"id":"planned"}',
        occurrence: 0,
        due_at: start + 5_000,
      },
    ]);

    machine.send({ type: 'HOLD' });
    expect(storedTimers(storage)).toEqual(['{"id":"planned"}']);

    evict();
    vi.setSystemTime(start + 5_000);
    const woken = job(storage);
    await woken.alarm();

    expect(woken.snapshot?.value).toBe('running');
    expect(woken.snapshot?.context.attempts).toBe(3);
    expect(storedTimers(storage)).toEqual([]);
  });

  it('deletes the event when the machine cancels its id', async () => {
    const storage = new FakeStorage();
    const machine = job(storage);
    machine.start();
    machine.send({ type: 'PLAN' });
    machine.send({ type: 'UNPLAN' });

    expect(storedTimers(storage)).toEqual([]);

    await advance(10_000);
    await machine.alarm();
    expect(machine.snapshot?.value).toBe('idle');
  });

  it('stores an event raised without an id under its sequence number and delivers it', async () => {
    const storage = new FakeStorage();
    const machine = job(storage);
    machine.start();
    machine.send({ type: 'PLAN_UNNAMED' });

    expect(storedTimers(storage)).toEqual(['{"seq":0}']);

    await advance(5_000);

    expect(machine.snapshot?.value).toBe('running');
    expect(machine.snapshot?.context.attempts).toBe(4);
    expect(storedTimers(storage)).toEqual([]);
  });
});

describe('a delayed send to the machine itself', () => {
  it('keeps an immediate self-send from an after transition separate', async () => {
    const machine = new DurabilityMachine({
      context: contextFor(new FakeStorage()),
      machine: createMachine({
        id: 'notice',
        schemas: { events: { NOTIFY: types<{}>() } },
        initial: 'waiting',
        states: {
          waiting: {
            after: {
              1000: ({ self }, enqueue) => {
                enqueue.sendTo(self, { type: 'NOTIFY' });
              },
            },
            on: { NOTIFY: { target: 'sent' } },
          },
          sent: {},
        },
      }),
    });

    const events: Array<string | undefined> = [];
    machine.subscribe(({ event }) => events.push(event));
    machine.start();
    await advance(1_000);
    expect(events).toEqual([undefined, 'xstate.timer', 'NOTIFY']);
  });

  it('retries a failed delivery after eviction without committing its writes twice', async () => {
    const storage = new FakeStorage();
    storage.sql.exec('CREATE TABLE receipts (amount INTEGER)');
    let attempts = 0;

    const payment = createMachine({
      id: 'payment',
      schemas: { events: { CHARGE: types<{ amount: number }>() } },
      initial: 'waiting',
      states: {
        waiting: {
          entry: ({ self }, enqueue) => {
            enqueue.sendTo(
              self,
              { type: 'CHARGE', amount: 42 },
              { delay: 1_000 }
            );
          },
          on: {
            CHARGE: ({ event }, enqueue) => {
              enqueue(() => {
                storage.sql.exec(
                  'INSERT INTO receipts VALUES (?)',
                  event.amount
                );
                attempts++;

                if (attempts === 1) {
                  throw new Error('charge failed');
                }
              });

              return { target: 'paid' };
            },
          },
        },
        paid: {},
      },
    });

    const reported = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    const first = new DurabilityMachine({
      context: contextFor(storage),
      machine: payment,
    });

    first.start();
    await advance(1_000);
    expect(attempts).toBe(1);
    expect(first.snapshot?.value).toBe('waiting');
    expect(rows(storage, 'receipts')).toEqual([]);
    expect(rows(storage, 'durability_machine_timers')).toMatchObject([
      { due_at: start + 16_000 },
    ]);
    expect(reported).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'durability.machine.timer_failed' })
    );
    evict();

    const restored = new DurabilityMachine({
      context: contextFor(storage),
      machine: payment,
    });

    await advance(14_999);
    expect(attempts).toBe(1);
    await advance(1);
    await restored.alarm();
    await restored.alarm();
    expect(restored.snapshot?.value).toBe('paid');
    expect(attempts).toBe(2);
    expect(rows(storage, 'receipts')).toEqual([{ amount: 42 }]);
    expect(storedTimers(storage)).toEqual([]);
  });
});

describe('two timers due on the same wake', () => {
  const expiringLease = () =>
    createMachine({
      id: 'lease',
      initial: 'held',
      states: {
        held: { after: { 1_000: { target: 'expired' } } },
        expired: { type: 'final' },
      },
    });

  const rollBackSync = (storage: FakeStorage, write: () => void): void => {
    const abort = new Error('abort');

    try {
      storage.transactionSync(() => {
        write();
        throw abort;
      });
    } catch (error) {
      if (error !== abort) {
        throw error;
      }
    }
  };

  const restartInstance = (
    machine: { instance(key: string): { delete(): boolean; start(): unknown } },
    key: string
  ): void => {
    const target = machine.instance(key);
    target.delete();
    target.start();
  };

  const startKeys = (
    machine: { instance(key: string): { start(): unknown } },
    keys: readonly string[]
  ): void => {
    for (const key of keys) {
      machine.instance(key).start();
    }
  };

  const wakeAt = async (
    machine: { alarm(): Promise<void> },
    atMs: number
  ): Promise<void> => {
    vi.setSystemTime(atMs);
    await machine.alarm();
  };

  const captureConsoleErrors = () =>
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

  it('does not fire a listed deadline on a new instance under the same key', async () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    const lease = expiringLease();

    const neighbor = new DurabilityMachine({
      context,
      machine: lease,
      channel: 'other',
    });

    const fired: Array<{ key: string | undefined; accepted: boolean }> = [];

    const machine = new DurabilityMachine({
      context,
      machine: lease,
      onLifecycleEvent(event) {
        if (event.type !== 'timer_fired') {
          return;
        }

        fired.push({ key: event.key, accepted: event.accepted });

        if (event.key === 'first') {
          restartInstance(machine, 'second');
        }
      },
    });

    neighbor.instance('second').start();
    startKeys(machine, ['first', 'second']);
    await wakeAt(machine, start + 1_000);

    expect(neighbor.instance('second').snapshot?.status).toBe('done');
    expect(machine.instance('first').snapshot?.status).toBe('done');
    expect(machine.instance('second').snapshot?.value).toBe('held');
    expect(fired).toEqual([{ key: 'first', accepted: true }]);
    expect(rows(storage, 'durability_machine_timers')).toMatchObject([
      { machine: 'second', due_at: start + 2_000 },
    ]);

    await wakeAt(machine, start + 2_000);
    expect(machine.instance('second').snapshot?.value).toBe('expired');
    expect(fired).toEqual([
      { key: 'first', accepted: true },
      { key: 'second', accepted: true },
    ]);
  });

  it('skips a listed deadline when an earlier firing deletes the instance without restarting it', async () => {
    const storage = new FakeStorage();
    const reported = captureConsoleErrors();
    const fired: Array<string | undefined> = [];

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: expiringLease(),
      onLifecycleEvent(event) {
        if (event.type !== 'timer_fired') {
          return;
        }

        fired.push(event.key);

        if (event.key === 'first') {
          machine.instance('second').delete();
        }
      },
    });

    startKeys(machine, ['first', 'second']);
    await wakeAt(machine, start + 1_000);

    expect(machine.instance('first').snapshot?.status).toBe('done');
    expect(machine.instance('second').snapshot).toBeUndefined();
    expect(fired).toEqual(['first']);
    expect(rows(storage, 'durability_machine_timers')).toEqual([]);
    expect(reported).not.toHaveBeenCalled();
  });

  it('does not spin or skip other due timers when a replacement schedules an immediate deadline', async () => {
    const storage = new FakeStorage();

    const immediate = createMachine({
      id: 'immediate',
      initial: 'armed',
      states: {
        armed: { after: { 0: { target: 'done' } } },
        done: { type: 'final' },
      },
    });

    let restarts = 0;

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: immediate,
      onLifecycleEvent(event) {
        if (
          event.type === 'timer_fired' &&
          event.key === 'first' &&
          restarts < 3
        ) {
          restarts += 1;
          restartInstance(machine, 'first');
        }
      },
    });

    startKeys(machine, ['first', 'last']);
    await machine.alarm();

    expect(restarts).toBe(1);
    expect(machine.instance('last').snapshot?.value).toBe('done');
    expect(machine.instance('first').snapshot?.value).toBe('armed');

    await machine.alarm();
    expect(restarts).toBe(2);
    expect(machine.instance('first').snapshot?.value).toBe('armed');
  });

  it('handles repeated deletion and self-deletion across a batch', async () => {
    const storage = new FakeStorage();
    const fired: Array<string | undefined> = [];

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: expiringLease(),
      onLifecycleEvent(event) {
        if (event.type !== 'timer_fired') {
          return;
        }

        fired.push(event.key);

        if (event.key === 'first') {
          restartInstance(machine, 'second');
          restartInstance(machine, 'second');
        }

        if (event.key !== undefined && event.key !== 'second') {
          machine.instance(event.key).delete();
        }
      },
    });

    startKeys(machine, ['first', 'second', 'third', 'fourth']);
    await wakeAt(machine, start + 1_000);

    expect(fired).toEqual(['first', 'fourth', 'third']);
    expect(machine.instance('first').snapshot).toBeUndefined();
    expect(machine.instance('third').snapshot).toBeUndefined();
    expect(machine.instance('fourth').snapshot).toBeUndefined();
    expect(machine.instance('second').snapshot?.value).toBe('held');

    await wakeAt(machine, start + 2_000);
    expect(machine.instance('second').snapshot?.value).toBe('expired');
  });

  it('fires the listed deadline when an earlier deletion rolls back', async () => {
    const storage = new FakeStorage();

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: expiringLease(),
      onLifecycleEvent(event) {
        if (event.type !== 'timer_fired' || event.key !== 'first') {
          return;
        }

        rollBackSync(storage, () => {
          machine.instance('second').delete();
        });

        rollBackSync(storage, () => {
          restartInstance(machine, 'third');
        });
      },
    });

    startKeys(machine, ['first', 'second', 'third']);
    await wakeAt(machine, start + 1_000);

    expect(machine.instance('first').snapshot?.value).toBe('expired');
    expect(machine.instance('second').snapshot?.value).toBe('expired');
    expect(machine.instance('third').snapshot?.value).toBe('expired');
    expect(rows(storage, 'durability_machine_timers')).toEqual([]);
  });

  it('postpones a failing timer without postponing a replacement deadline', async () => {
    const storage = new FakeStorage();
    const reported = captureConsoleErrors();
    let shouldFailExpiry = false;

    const flaky = createMachine({
      id: 'flaky',
      initial: 'held',
      states: {
        held: {
          after: {
            1_000: (_, enqueue) => {
              enqueue(() => {
                if (shouldFailExpiry) {
                  throw new Error('expiry failed');
                }
              });

              return { target: 'expired' };
            },
          },
        },
        expired: { type: 'final' },
      },
    });

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: flaky,
      onLifecycleEvent(event) {
        if (event.type === 'timer_fired' && event.key === 'first') {
          shouldFailExpiry = true;
          restartInstance(machine, 'second');
        }
      },
    });

    startKeys(machine, ['first', 'second', 'third']);
    await wakeAt(machine, start + 1_000);

    expect(machine.instance('first').snapshot?.value).toBe('expired');
    expect(machine.instance('second').snapshot?.value).toBe('held');
    expect(machine.instance('third').snapshot?.value).toBe('held');
    expect(reported).toHaveBeenCalledTimes(1);
    expect(rows(storage, 'durability_machine_timers')).toMatchObject([
      { machine: 'second', due_at: start + 2_000 },
      { machine: 'third', due_at: start + 16_000 },
    ]);

    shouldFailExpiry = false;
    await wakeAt(machine, start + 2_000);
    expect(machine.instance('second').snapshot?.value).toBe('expired');
    expect(machine.instance('third').snapshot?.value).toBe('held');

    await wakeAt(machine, start + 16_000);
    expect(machine.instance('third').snapshot?.value).toBe('expired');
  });

  it('drains a backlog of more than 100 due timers across wakes with deletions', async () => {
    const storage = new FakeStorage();
    let firedCount = 0;

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: expiringLease(),
      onLifecycleEvent(event) {
        if (event.type !== 'timer_fired') {
          return;
        }

        firedCount += 1;

        if (event.key === 'k-000') {
          restartInstance(machine, 'k-001');
        }
      },
    });

    const backlogKeys = Array.from(
      { length: 120 },
      (_, index) => `k-${String(index).padStart(3, '0')}`
    );

    startKeys(machine, backlogKeys);
    await wakeAt(machine, start + 1_000);

    expect(firedCount).toBe(99);
    expect(machine.instance('k-001').snapshot?.value).toBe('held');
    expect(machine.instance('k-119').snapshot?.value).toBe('held');

    await machine.alarm();
    expect(firedCount).toBe(119);
    expect(machine.instance('k-119').snapshot?.value).toBe('expired');
    expect(machine.instance('k-001').snapshot?.value).toBe('held');

    await wakeAt(machine, start + 2_000);
    expect(firedCount).toBe(120);
    expect(machine.instance('k-001').snapshot?.value).toBe('expired');
    expect(rows(storage, 'durability_machine_timers')).toEqual([]);
  });

  it('rejects a listed deadline when rolled_back during sync replaces the instance', async () => {
    const storage = new FakeStorage();

    const touchedLease = createMachine({
      id: 'lease',
      schemas: {
        context: types<{ touches: number }>(),
        events: { TOUCH: types<{}>() },
      },
      context: { touches: 0 },
      initial: 'held',
      states: {
        held: {
          after: { 1_000: { target: 'expired' } },
          on: {
            TOUCH: ({ context }) => ({
              context: { touches: context.touches + 1 },
            }),
          },
        },
        expired: { type: 'final' },
      },
    });

    const fired: Array<string | undefined> = [];

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: touchedLease,
      onLifecycleEvent(event) {
        if (event.type === 'timer_fired') {
          fired.push(event.key);

          if (event.key === 'first') {
            rollBackSync(storage, () => {
              machine.instance('second').send({ type: 'TOUCH' });
            });
          }
        }

        if (event.type === 'rolled_back' && event.key === 'second') {
          restartInstance(machine, 'second');
        }
      },
    });

    startKeys(machine, ['first', 'second']);
    await wakeAt(machine, start + 1_000);

    expect(machine.instance('first').snapshot?.value).toBe('expired');
    expect(machine.instance('second').snapshot?.value).toBe('held');
    expect(fired).toEqual(['first']);
    expect(rows(storage, 'durability_machine_timers')).toMatchObject([
      { machine: 'second', due_at: start + 2_000 },
    ]);

    await wakeAt(machine, start + 2_000);
    expect(machine.instance('second').snapshot?.value).toBe('expired');
  });

  it('does not postpone a replacement timer if checking the stale row throws', async () => {
    const storage = new FakeStorage();
    const reported = captureConsoleErrors();
    let shouldFailNextRevisionRead = false;
    const originalExec = storage.sql.exec.bind(storage.sql);

    vi.spyOn(storage.sql, 'exec').mockImplementation((query, ...bindings) => {
      if (
        shouldFailNextRevisionRead &&
        query.includes('SELECT revision FROM durability_machines') &&
        bindings[1] === 'second'
      ) {
        shouldFailNextRevisionRead = false;
        throw new Error('transient read failure');
      }

      return originalExec(query, ...bindings);
    });

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: expiringLease(),
      onLifecycleEvent(event) {
        if (event.type === 'timer_fired' && event.key === 'first') {
          restartInstance(machine, 'second');
          shouldFailNextRevisionRead = true;
        }
      },
    });

    startKeys(machine, ['first', 'second']);
    await wakeAt(machine, start + 1_000);

    expect(machine.instance('first').snapshot?.value).toBe('expired');
    expect(machine.instance('second').snapshot?.value).toBe('held');
    expect(reported).toHaveBeenCalledTimes(1);
    expect(rows(storage, 'durability_machine_timers')).toMatchObject([
      { machine: 'second', due_at: start + 2_000 },
    ]);

    await wakeAt(machine, start + 2_000);
    expect(machine.instance('second').snapshot?.value).toBe('expired');
  });

  it('keeps a timer that the one fired before it scheduled again', async () => {
    const storage = new FakeStorage();

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: createMachine({
        id: 'lease',
        schemas: { events: { renew: types<{}>() } },
        initial: 'held',
        states: {
          held: {
            entry: (_, enqueue) => {
              enqueue.raise(
                { type: 'renew' },
                { delay: 20_000, id: 'renewal' }
              );
            },
            after: { 30_000: { target: 'lapsed' } },
            on: { renew: { target: 'held', reenter: true } },
          },
          lapsed: {},
        },
      }),
    });

    machine.start();
    evict();

    vi.setSystemTime(start + 31_000);

    const deadlines = () =>
      rows(storage, 'durability_machine_timers')
        .map((row) => row['due_at'])
        .sort();

    expect(deadlines()).toEqual([start + 20_000, start + 30_000]);
    await machine.alarm();

    expect(machine.snapshot?.value).toBe('held');
    expect(deadlines()).toEqual([start + 51_000, start + 61_000]);

    vi.setSystemTime(start + 51_000);
    await machine.alarm();
    vi.setSystemTime(start + 120_000);
    await machine.alarm();

    expect(machine.snapshot?.value).toBe('held');
    expect(storedTimers(storage)).toHaveLength(2);
  });
});

describe('a due timer and an interrupted actor', () => {
  it('does not restart expired work beyond the first batch of due timers', async () => {
    const storage = new FakeStorage();
    const run = vi.fn(() => deferred<string>().promise);

    const review = createMachine({
      id: 'review',
      initial: 'reading',
      states: {
        reading: {
          invoke: { id: 'read', src: createAsyncLogic({ run }) },
          after: { [minute]: { target: 'overdue' } },
        },
        overdue: {},
      },
    });

    const first = new DurabilityMachine({
      context: contextFor(storage),
      machine: review,
    });

    for (let index = 0; index < 101; index++) {
      first.instance(String(index)).start();
    }

    await flush();
    expect(run).toHaveBeenCalledTimes(101);
    evict();
    vi.setSystemTime(start + minute);

    const woken = new DurabilityMachine({
      context: contextFor(storage),
      machine: review,
    });

    await flush();

    expect(run).toHaveBeenCalledTimes(101);
    await advance(1);
    expect(storedTimers(storage)).toEqual([]);
    expect(woken.instance('99').snapshot?.value).toBe('overdue');
  });

  it('fires the timer before the actor is started again, and does not start it once its state is left', async () => {
    const storage = new FakeStorage();
    const run = vi.fn(() => deferred<string>().promise);

    const reported = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    const review = () =>
      new DurabilityMachine({
        context: contextFor(storage),
        machine: createMachine({
          id: 'review',
          initial: 'reading',
          states: {
            reading: {
              invoke: { id: 'read', src: createAsyncLogic({ run }) },
              after: { [minute]: { target: 'overdue' } },
            },
            overdue: {},
          },
        }),
      });

    review().start();
    await flush();
    expect(run).toHaveBeenCalledTimes(1);

    evict();
    vi.setSystemTime(start + minute);
    const woken = review();
    await flush();

    expect(woken.snapshot?.value).toBe('overdue');
    expect(run).toHaveBeenCalledTimes(1);
    expect(storedMachine(storage)).toMatchObject({ live_work: 0 });
    expect(storedTimers(storage)).toEqual([]);
    expect(reported).not.toHaveBeenCalled();
  });
});
