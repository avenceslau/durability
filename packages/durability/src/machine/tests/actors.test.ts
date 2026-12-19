import {
  createAsyncLogic,
  createCallbackLogic,
  createMachine,
  TimeoutError,
  types,
  type ActorRefFrom,
  type AsyncLogicArgs,
} from 'xstate';
import * as v from 'valibot';
import { describe, expect, it, vi } from 'vitest';
import { MachineUnsupportedError, serializeError } from '../../errors';
import { contextFor, FakeStorage } from '../../test-fakes';
import { DurabilityMachine, type DurabilityMachineEvent } from '../index';
import {
  advance,
  countWrites,
  deferred,
  evict,
  flush,
  inRolledBackTransaction,
  minute,
  start,
  storedMachine,
  useFakeClockInEachTest,
  type Deferred,
} from './support';

useFakeClockInEachTest();

type CopyInput = { from: number };

type Run = AsyncLogicArgs<number, CopyInput> & { pending: Deferred<number> };

const importMachine = (runs: Run[], leaveWhenInterrupted: boolean) => {
  const copy = createAsyncLogic({
    run: (args: AsyncLogicArgs<number, CopyInput>) => {
      const pending = deferred<number>();
      runs.push({ ...args, pending });

      return pending.promise;
    },
  });

  return createMachine({
    id: 'import',
    schemas: {
      context: types<{ rows: number; failure?: string }>(),
      events: {
        START: types<{}>(),
        STOP: types<{}>(),
        RESTART: types<{}>(),
        PAUSE: types<{}>(),
        RESUME: types<{}>(),
        'durability.interrupted': types<{ actorId: string }>(),
      },
    },
    actors: { copy },
    context: { rows: 0 },
    initial: 'idle',
    states: {
      idle: { on: { START: { target: 'copying' } } },
      copying: {
        invoke: {
          id: 'copy',
          src: 'copy',
          input: ({ context }) => ({ from: context.rows }),
          onDone: ({ event }) => ({
            target: 'finished',
            context: { rows: event.output },
          }),
          onError: ({ event }) => ({
            target: 'failed',
            context: { failure: serializeError(event.error).message },
          }),
        },
        initial: 'busy',
        on: {
          STOP: { target: 'idle' },
          RESTART: ({ context }) => ({
            target: 'copying',
            reenter: true,
            context: { rows: context.rows + 100 },
          }),
        },
        states: {
          busy: { on: { PAUSE: { target: 'draining' } } },
          draining: {
            on: {
              RESUME: { target: 'busy' },
              'durability.interrupted': ({ event }) => {
                if (!leaveWhenInterrupted || event.actorId !== 'copy') {
                  return undefined;
                }

                return { target: '#import.paused' };
              },
            },
          },
        },
      },
      paused: { on: { RESUME: { target: 'copying' } } },
      finished: {},
      failed: {},
    },
  });
};

const importer = (
  storage = new FakeStorage(),
  options: { alarmHandoffMs?: number; leaveWhenInterrupted?: boolean } = {}
) => {
  const runs: Run[] = [];
  const events: DurabilityMachineEvent[] = [];

  const machine = new DurabilityMachine({
    context: contextFor(storage),
    ...(options.alarmHandoffMs === undefined
      ? undefined
      : { alarmHandoffMs: options.alarmHandoffMs }),
    machine: importMachine(runs, options.leaveWhenInterrupted ?? false),
    onLifecycleEvent: (event) => {
      events.push(event);
    },
  });

  return { storage, machine, runs, events };
};

it('starts committed actors even when inspection of an earlier event throws', async () => {
  const runs: Run[] = [];

  const reported = vi
    .spyOn(console, 'error')
    .mockImplementation(() => undefined);

  const machine = new DurabilityMachine({
    context: contextFor(new FakeStorage()),
    machine: importMachine(runs, false),
    inspect: () => {
      throw new Error('inspector failed');
    },
  });

  machine.start();
  machine.send({ type: 'START' });
  await flush();

  expect(reported).toHaveBeenCalledWith(
    expect.objectContaining({ event: 'durability.machine.inspector_failed' })
  );
  expect(runs).toHaveLength(1);
  runs[0]!.pending.resolve(5);
  await flush();
  expect(machine.snapshot?.value).toBe('finished');
});

const copying = async () => {
  const started = importer();
  started.machine.start();
  started.machine.send({ type: 'START' });
  await flush();

  return started;
};

const storedChildSchema = v.object({
  snapshot: v.object({ status: v.string() }),
});

const persistedChildrenSchema = v.object({
  children: v.record(v.string(), storedChildSchema),
});

const storedChildren = (
  storage: FakeStorage
): Record<string, v.InferOutput<typeof storedChildSchema>> => {
  const snapshot = storedMachine(storage)?.['snapshot'];

  return v.parse(persistedChildrenSchema, JSON.parse(String(snapshot)))
    .children;
};

describe('an async actor', () => {
  it('starts once its state is committed and is stored in the snapshot row', async () => {
    const { storage, machine, runs } = importer();
    machine.start();
    const writes = countWrites(storage);

    machine.send({ type: 'START' });

    expect(runs).toEqual([]);
    expect(storedMachine(storage)).toMatchObject({ live_work: 1 });
    expect(storedChildren(storage)).toEqual({
      copy: { snapshot: { status: 'active' } },
    });
    expect(writes.rows()).toEqual({ durability_machines: 1 });

    await flush();

    expect(runs).toHaveLength(1);
    expect(runs[0]?.input).toEqual({ from: 0 });
    expect(runs[0]?.signal.aborted).toBe(false);
    expect(runs[0]?.self.id).toBe('copy');
    expect(runs[0]?.system).toBe(runs[0]?.self.system);
  });

  it('keeps running through transitions between the child states of its state', async () => {
    const { machine, runs } = await copying();

    machine.send({ type: 'PAUSE' });
    machine.send({ type: 'RESUME' });
    await flush();

    expect(runs).toHaveLength(1);
    expect(runs[0]?.signal.aborted).toBe(false);
    expect(machine.snapshot?.value).toEqual({ copying: 'busy' });
  });

  it('feeds its result back as the done event in one commit, which clears its live work', async () => {
    const { storage, machine, runs } = await copying();
    const writes = countWrites(storage);

    runs[0]?.pending.resolve(250);
    await flush();

    expect(machine.snapshot?.value).toBe('finished');
    expect(machine.snapshot?.context.rows).toBe(250);
    expect(storedMachine(storage)).toMatchObject({ live_work: 0 });
    expect(storedChildren(storage)).toEqual({});
    expect(writes.rows()).toEqual({ durability_machines: 1 });
  });

  it('feeds a rejection back as the error event once, without starting it again', async () => {
    const { machine, runs } = await copying();

    runs[0]?.pending.reject(new Error('source unreachable'));
    await advance(10 * minute);

    expect(runs).toHaveLength(1);
    expect(machine.snapshot?.value).toBe('failed');
    expect(machine.snapshot?.context.failure).toBe('source unreachable');
  });

  it('keeps the state and is not started again after an error the machine does not handle', async () => {
    const storage = new FakeStorage();
    const events: DurabilityMachineEvent[] = [];
    let runs = 0;

    const printed = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    const watcher = () =>
      new DurabilityMachine({
        context: contextFor(storage),
        machine: createMachine({
          id: 'watch',
          initial: 'watching',
          states: {
            watching: {
              invoke: {
                id: 'poll',
                src: createAsyncLogic({
                  run: () => {
                    runs += 1;

                    return Promise.reject(new Error('source unreachable'));
                  },
                }),
              },
            },
          },
        }),
        onLifecycleEvent: (event) => {
          events.push(event);
        },
      });

    const machine = watcher();
    machine.start();
    await flush();

    // XState would end the machine here, with the status `error`.
    expect(machine.snapshot).toMatchObject({
      status: 'active',
      value: 'watching',
    });
    expect(storedMachine(storage)).toMatchObject({ live_work: 0 });
    expect(events[events.length - 1]).toMatchObject({
      type: 'actor_error_unhandled',
      actorId: 'poll',
      error: { name: 'Error', message: 'source unreachable' },
    });
    expect(printed).toHaveBeenCalledTimes(1);
    expect(printed.mock.calls[0]?.[0]).toMatchObject({
      event: 'durability.machine.actor_error_unhandled',
      machine: 'watch',
    });
    expect(storage.alarmAt).toBeNull();

    evict();
    const next = watcher();
    await advance(minute);

    expect(runs).toBe(1);
    expect(next.snapshot?.value).toBe('watching');
  });

  it('is aborted when its state is left, and its late result is ignored', async () => {
    const { storage, machine, runs, events } = await copying();

    machine.send({ type: 'STOP' });
    expect(storedMachine(storage)).toMatchObject({ live_work: 0 });
    expect(runs[0]?.signal.aborted).toBe(false);

    await flush();
    expect(runs[0]?.signal.aborted).toBe(true);
    expect(events[events.length - 1]).toMatchObject({
      type: 'actor_stopped',
      actorId: 'copy',
    });

    const revision = storedMachine(storage)?.['revision'];
    events.length = 0;
    runs[0]?.pending.resolve(250);
    await flush();

    expect(machine.snapshot?.value).toBe('idle');
    expect(machine.snapshot?.context.rows).toBe(0);
    expect(storedMachine(storage)?.['revision']).toBe(revision);
    expect(events).toEqual([]);
  });

  it('is replaced when its state is re-entered, and only the new one is listened to', async () => {
    const { machine, runs } = await copying();

    machine.send({ type: 'RESTART' });
    await flush();

    expect(runs).toHaveLength(2);
    expect(runs[0]?.signal.aborted).toBe(true);
    expect(runs[1]?.input).toEqual({ from: 100 });

    runs[0]?.pending.resolve(1);
    await flush();
    expect(machine.snapshot?.value).toEqual({ copying: 'busy' });

    runs[1]?.pending.resolve(350);
    await flush();
    expect(machine.snapshot?.value).toBe('finished');
    expect(machine.snapshot?.context.rows).toBe(350);
  });

  it('aborts its signal when its own timeout passes, and the machine gets a TimeoutError', async () => {
    const signals: AbortSignal[] = [];

    const machine = new DurabilityMachine({
      context: contextFor(new FakeStorage()),
      machine: createMachine({
        id: 'upload',
        schemas: { context: types<{ timedOut: boolean }>() },
        context: { timedOut: false },
        initial: 'uploading',
        states: {
          uploading: {
            invoke: {
              id: 'send',
              src: createAsyncLogic({
                timeout: 1_000,
                run: ({ signal }) => {
                  signals.push(signal);

                  return deferred<string>().promise;
                },
              }),
              onError: ({ event }) => ({
                target: 'failed',
                context: { timedOut: event.error instanceof TimeoutError },
              }),
            },
          },
          failed: {},
        },
      }),
    });

    machine.start();
    await flush();
    expect(signals[0]?.aborted).toBe(false);

    await advance(1_000);

    expect(signals[0]?.aborted).toBe(true);
    expect(machine.snapshot?.value).toBe('failed');
    expect(machine.snapshot?.context.timedOut).toBe(true);
  });

  it('rejects a step, which only a recorded run could keep', async () => {
    const machine = new DurabilityMachine({
      context: contextFor(new FakeStorage()),
      machine: createMachine({
        id: 'charge',
        schemas: { context: types<{ unsupported: boolean }>() },
        context: { unsupported: false },
        initial: 'charging',
        states: {
          charging: {
            invoke: {
              id: 'card',
              src: createAsyncLogic({
                run: (_, enqueue) =>
                  enqueue.step('authorize', () => 'authorized'),
              }),
              onDone: { target: 'charged' },
              onError: ({ event }) => ({
                target: 'failed',
                context: {
                  unsupported: event.error instanceof MachineUnsupportedError,
                },
              }),
            },
          },
          charged: {},
          failed: {},
        },
      }),
    });

    machine.start();
    await flush();

    expect(machine.snapshot?.value).toBe('failed');
    expect(machine.snapshot?.context.unsupported).toBe(true);
  });
});

describe('a callback actor', () => {
  const subscription = () => {
    const sentBack: Array<(event: { type: string }) => void> = [];
    const received: Array<{ type: string }> = [];
    const cleanup = vi.fn();
    const storage = new FakeStorage();

    const watch = createCallbackLogic<{ type: 'ping' }>(
      ({ sendBack, receive }) => {
        sentBack.push(sendBack);
        receive((event) => {
          received.push(event);
        });

        return cleanup;
      }
    );

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: createMachine({
        id: 'subscription',
        schemas: {
          context: types<{ ticks: number }>(),
          events: {
            tick: types<{}>(),
            ping: types<{}>(),
            cancel: types<{}>(),
          },
          children: { watch: types<ActorRefFrom<typeof watch>>() },
        },
        actors: { watch },
        context: { ticks: 0 },
        initial: 'watching',
        states: {
          watching: {
            invoke: { id: 'watch', src: 'watch' },
            on: {
              tick: ({ context }) => ({
                context: { ticks: context.ticks + 1 },
              }),
              ping: ({ children }, enqueue) => {
                enqueue.sendTo(children.watch, { type: 'ping' });
              },
              cancel: { target: 'cancelled' },
            },
          },
          cancelled: {},
        },
      }),
    });

    return { storage, machine, sentBack, received, cleanup };
  };

  it('applies what it sends back as an ordinary event in one commit', async () => {
    const { storage, machine, sentBack } = subscription();
    machine.start();
    await flush();
    const writes = countWrites(storage);

    sentBack[0]?.({ type: 'tick' });
    await flush();

    expect(machine.snapshot?.context.ticks).toBe(1);
    expect(writes.rows()).toEqual({ durability_machines: 1 });
  });

  it('receives what the machine sends it once the commit stands', async () => {
    const { machine, received } = subscription();
    machine.start();
    await flush();

    machine.send({ type: 'ping' });
    expect(received).toEqual([]);

    await flush();
    expect(received).toEqual([{ type: 'ping' }]);
  });

  it('is cleaned up when its state is left', async () => {
    const { machine, cleanup } = subscription();
    machine.start();
    await flush();

    machine.send({ type: 'cancel' });
    expect(cleanup).not.toHaveBeenCalled();

    await flush();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
});

describe('a spawned actor', () => {
  const editor = (storage: FakeStorage, signals: AbortSignal[]) => {
    const upload = createAsyncLogic({
      run: ({ signal }) => {
        signals.push(signal);

        return deferred<string>().promise;
      },
    });

    return new DurabilityMachine({
      context: contextFor(storage),
      machine: createMachine({
        id: 'document',
        schemas: {
          events: { upload: types<{}>(), cancel: types<{}>() },
          children: { file: types<ActorRefFrom<typeof upload>>() },
        },
        actors: { upload },
        initial: 'editing',
        states: {
          editing: {
            on: {
              upload: (_, enqueue) => {
                enqueue.spawn('upload', { id: 'file' });
              },
              cancel: ({ children }, enqueue) => {
                enqueue.stop(children.file);
              },
            },
          },
        },
      }),
    });
  };

  it('starts once its commit stands, is stored, and stops when the machine stops it', async () => {
    const storage = new FakeStorage();
    const signals: AbortSignal[] = [];
    const machine = editor(storage, signals);

    machine.start();
    machine.send({ type: 'upload' });

    expect(signals).toEqual([]);
    expect(storedMachine(storage)).toMatchObject({ live_work: 1 });
    expect(storedChildren(storage)).toEqual({
      file: { snapshot: { status: 'active' } },
    });

    await flush();
    expect(signals).toHaveLength(1);

    machine.send({ type: 'cancel' });
    expect(storedMachine(storage)).toMatchObject({ live_work: 0 });
    expect(signals[0]?.aborted).toBe(false);

    await flush();
    expect(signals[0]?.aborted).toBe(true);
  });

  it('is started again after an eviction', async () => {
    const storage = new FakeStorage();
    const signals: AbortSignal[] = [];
    const machine = editor(storage, signals);
    machine.start();
    machine.send({ type: 'upload' });
    await flush();
    evict();

    editor(storage, signals);
    await flush();

    expect(signals).toHaveLength(2);
    expect(signals[1]?.aborted).toBe(false);
  });
});

describe('an actor and rollbacks', () => {
  it("never starts when the caller's transaction rolls its state back", async () => {
    const { storage, machine, runs } = importer();
    machine.start();
    await flush();

    inRolledBackTransaction(storage, () => {
      machine.send({ type: 'START' });
    });

    await advance(minute);
    expect(runs).toEqual([]);
    expect(machine.snapshot?.value).toBe('idle');
    expect(storage.alarmAt).toBeNull();
  });

  it('is stopped by the next event when an asynchronous transaction that started it rolled back', async () => {
    const { storage, machine, runs, events } = importer();
    machine.start();
    await flush();

    await expect(
      storage.transaction(async () => {
        machine.send({ type: 'START' });
        await flush();
        expect(runs).toHaveLength(1);
        expect(runs[0]?.signal.aborted).toBe(false);
        throw new Error('rolled back');
      })
    ).rejects.toThrow('rolled back');

    expect(runs).toHaveLength(1);
    expect(runs[0]?.signal.aborted).toBe(false);

    expect(machine.send({ type: 'STOP' }).accepted).toBe(false);
    expect(machine.snapshot?.value).toBe('idle');
    expect(runs[0]?.signal.aborted).toBe(true);
    expect(events.map((event) => event.type)).toContain('rolled_back');

    await advance(minute);
    expect(runs).toHaveLength(1);
  });

  it('is stopped and started again when an asynchronous transaction rolled back a later step of its state', async () => {
    const { storage, machine, runs } = await copying();

    await expect(
      storage.transaction(async () => {
        machine.send({ type: 'PAUSE' });
        await flush();
        throw new Error('rolled back');
      })
    ).rejects.toThrow('rolled back');

    expect(machine.send({ type: 'PAUSE' }).accepted).toBe(true);
    expect(runs[0]?.signal.aborted).toBe(true);

    await flush();

    expect(runs).toHaveLength(2);
    expect(runs[1]?.input).toEqual({ from: 0 });
    expect(runs[1]?.signal.aborted).toBe(false);
  });
});

describe('an actor across an eviction', () => {
  it('is started again from the beginning when a request wakes the object in its state', async () => {
    const first = await copying();
    evict();

    const second = importer(first.storage);
    expect(second.runs).toEqual([]);

    await flush();
    expect(second.machine.snapshot?.value).toEqual({ copying: 'busy' });
    expect(second.runs).toHaveLength(1);
    expect(second.runs[0]?.input).toEqual({ from: 0 });

    second.runs[0]?.pending.resolve(40);
    await flush();
    expect(second.machine.snapshot?.value).toBe('finished');
  });

  it('announces the interruption, then the restart', async () => {
    const first = await copying();
    evict();

    const second = importer(first.storage);
    await flush();

    const announced = second.events.filter(
      (event) =>
        event.type === 'actor_interrupted' || event.type === 'actor_started'
    );

    expect(announced).toEqual([
      expect.objectContaining({ type: 'actor_interrupted', actorId: 'copy' }),
      expect.objectContaining({
        type: 'actor_started',
        actorId: 'copy',
        restarted: true,
        effectId: expect.stringMatching(/^restore:/),
      }),
    ]);
  });

  it('is started again by the alarm, once', async () => {
    const first = await copying();
    evict();

    const second = importer(first.storage);
    void second.machine.alarm();
    await flush();
    void second.machine.alarm();
    await flush();

    expect(second.runs).toHaveLength(1);
  });

  it('is not started when the stored state does not call for it', async () => {
    const first = await copying();
    first.runs[0]?.pending.resolve(10);
    await flush();
    evict();

    const second = importer(first.storage);
    await second.machine.alarm();

    expect(second.runs).toEqual([]);
  });

  it('is not started when the event sent before the restart leaves its state', async () => {
    const first = await copying();
    evict();

    const second = importer(first.storage);
    second.machine.send({ type: 'STOP' });
    await flush();

    expect(second.machine.snapshot?.value).toBe('idle');
    expect(second.runs).toEqual([]);
    expect(storedMachine(first.storage)).toMatchObject({ live_work: 0 });
  });

  it('is started when the event sent before the restart keeps its state', async () => {
    const first = await copying();
    evict();

    const second = importer(first.storage);
    second.machine.send({ type: 'PAUSE' });
    await flush();

    expect(second.machine.snapshot?.value).toEqual({ copying: 'draining' });
    expect(second.runs).toHaveLength(1);
  });

  it('is not started when the machine leaves its state on `durability.interrupted`', async () => {
    const first = await copying();
    first.machine.send({ type: 'PAUSE' });
    await flush();
    evict();

    const second = importer(first.storage, { leaveWhenInterrupted: true });
    await flush();

    expect(second.machine.snapshot?.value).toBe('paused');
    expect(second.runs).toEqual([]);
    expect(second.events).toContainEqual(
      expect.objectContaining({
        type: 'transition',
        event: 'durability.interrupted',
        to: 'paused',
      })
    );
  });

  it('leaves no timer of its state unfired after it is started again', async () => {
    const storage = new FakeStorage();
    const signals: AbortSignal[] = [];

    const patrol = createAsyncLogic({
      run: ({ signal }) => {
        signals.push(signal);

        return deferred<string>().promise;
      },
    });

    const patroller = () =>
      new DurabilityMachine({
        context: contextFor(storage),
        machine: createMachine({
          id: 'patrol',
          initial: 'patrolling',
          states: {
            patrolling: {
              invoke: { id: 'patrol', src: patrol },
              initial: 'walking',
              states: {
                walking: { after: { 5_000: { target: 'resting' } } },
                resting: {},
              },
            },
          },
        }),
      });

    patroller().start();
    await flush();
    evict();
    vi.setSystemTime(start + 1_000);

    const machine = patroller();
    await flush();
    expect(signals).toHaveLength(2);

    let alarmReturned = false;
    void machine.alarm().finally(() => {
      alarmReturned = true;
    });
    await advance(3_999);
    expect(machine.snapshot?.value).toEqual({ patrolling: 'walking' });
    await advance(1);

    expect(machine.snapshot?.value).toEqual({ patrolling: 'resting' });
    expect(signals).toHaveLength(2);
    expect(alarmReturned).toBe(false);
    expect(signals[1]?.aborted).toBe(false);
  });
});

describe('an actor whose event cannot be applied at once', () => {
  const watchMachine = (
    runs: Array<(event: { type: 'CHANGED' }) => void>,
    shouldFail: () => boolean
  ) =>
    createMachine({
      id: 'watch',
      schemas: {
        context: types<{ changes: number }>(),
        events: {
          CHANGED: types<{}>(),
          POKE: types<{}>(),
          RESTART: types<{}>(),
        },
      },
      context: { changes: 0 },
      initial: 'watching',
      states: {
        watching: {
          invoke: {
            id: 'watch',
            src: createCallbackLogic(({ sendBack }) => {
              runs.push(sendBack);
            }),
          },
          on: {
            CHANGED: ({ context }, enqueue) => {
              enqueue(() => {
                if (shouldFail()) {
                  throw new Error('index unavailable');
                }
              });

              return { context: { changes: context.changes + 1 } };
            },
            RESTART: { target: 'watching', reenter: true },
            POKE: (_, enqueue) => {
              enqueue(() => {
                runs[runs.length - 1]?.({ type: 'CHANGED' });

                if (shouldFail()) {
                  throw new Error('poke failed');
                }
              });
            },
          },
        },
      },
    });

  it('starts it again 15 seconds after an event of it could not be committed', async () => {
    const storage = new FakeStorage();
    const runs: Array<(event: { type: 'CHANGED' }) => void> = [];
    let isFailing = true;

    const printed = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: watchMachine(runs, () => isFailing),
    });

    machine.start();
    await flush();
    runs[0]?.({ type: 'CHANGED' });
    await flush();

    expect(machine.snapshot?.context.changes).toBe(0);
    expect(printed.mock.calls[0]?.[0]).toMatchObject({
      event: 'durability.machine.actor_event_failed',
      eventType: 'CHANGED',
    });

    await advance(5_000);
    void machine.alarm();
    await advance(9_999);
    expect(runs).toHaveLength(1);

    isFailing = false;
    void machine.alarm();
    await advance(1);
    expect(runs).toHaveLength(2);
    expect(machine.snapshot?.context.changes).toBe(0);

    runs[1]?.({ type: 'CHANGED' });
    await flush();
    expect(machine.snapshot?.context.changes).toBe(1);
  });

  it('drops callback events from a failed action or a rolled-back caller', async () => {
    const storage = new FakeStorage();
    const runs: Array<(event: { type: 'CHANGED' }) => void> = [];
    let failing = true;

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: watchMachine(runs, () => failing),
    });

    machine.start();
    await flush();
    expect(() => machine.send({ type: 'POKE' })).toThrow('poke failed');
    failing = false;
    await flush();
    expect(machine.snapshot?.context.changes).toBe(0);

    inRolledBackTransaction(storage, () => machine.send({ type: 'POKE' }));
    await flush();
    expect(machine.snapshot?.context.changes).toBe(0);
  });

  it('drops queued and late callback events across re-entry before cleanup', async () => {
    const runs: Array<(event: { type: 'CHANGED' }) => void> = [];

    const machine = new DurabilityMachine({
      context: contextFor(new FakeStorage()),
      machine: watchMachine(runs, () => false),
    });

    machine.start();
    await flush();
    machine.send({ type: 'POKE' });
    machine.send({ type: 'RESTART' });
    runs[0]!({ type: 'CHANGED' });
    await flush();

    expect(runs).toHaveLength(2);
    expect(machine.snapshot?.context.changes).toBe(0);
    runs[1]!({ type: 'CHANGED' });
    expect(machine.snapshot?.context.changes).toBe(1);
  });

  it('does not deliver a callback event to a replacement under the same key', async () => {
    const runs: Array<(event: { type: 'CHANGED' }) => void> = [];

    const machine = new DurabilityMachine({
      context: contextFor(new FakeStorage()),
      machine: watchMachine(runs, () => false),
    });

    const instance = machine.instance('watch');
    instance.start();
    await flush();

    instance.send({ type: 'POKE' });
    instance.delete();
    instance.start();
    runs[0]!({ type: 'CHANGED' });
    await flush();

    expect(runs).toHaveLength(2);
    expect(instance.snapshot?.context.changes).toBe(0);
  });

  it('applies an event an actor sends during a transition once the transition has ended', async () => {
    const storage = new FakeStorage();
    const runs: Array<(event: { type: 'CHANGED' }) => void> = [];

    const machine = new DurabilityMachine({
      context: contextFor(storage),
      machine: watchMachine(runs, () => false),
    });

    machine.start();
    await flush();

    expect(machine.send({ type: 'POKE' }).snapshot.context.changes).toBe(0);
    await flush();
    expect(machine.snapshot?.context.changes).toBe(1);
  });

  it('looks at the storage a bounded number of times once it has started an actor again', async () => {
    const storage = new FakeStorage();
    const runs: Array<(event: { type: 'CHANGED' }) => void> = [];

    const watcher = () =>
      new DurabilityMachine({
        context: contextFor(storage),
        machine: watchMachine(runs, () => false),
      });

    watcher().start();
    await flush();
    evict();
    watcher();
    await flush();
    expect(runs).toHaveLength(2);

    // An actor left marked as interrupted would be due again at once, for ever.
    const reads = vi.spyOn(storage.sql, 'exec');
    await advance(minute);

    expect(reads.mock.calls.length).toBeLessThan(50);
  });
});

describe('an actor and the alarm', () => {
  it('has the alarm armed shortly ahead when it starts outside an alarm invocation', async () => {
    const { storage, machine } = importer();
    machine.start();

    machine.send({ type: 'START' });
    expect(storage.alarmAt).toBe(start + 15_000);

    await advance(5_000);
    machine.send({ type: 'PAUSE' });
    expect(storage.alarmAt).toBe(start + 15_000);
  });

  it('keeps the alarm invocation that adopts it open until it settles', async () => {
    const { storage, machine, runs } = await copying();
    await advance(15_000);
    const setAlarm = vi.spyOn(storage, 'setAlarm');
    const deleteAlarm = vi.spyOn(storage, 'deleteAlarm');
    let returned = false;

    const invocation = (async () => {
      await machine.alarm({
        isRetry: false,
        retryCount: 0,
        scheduledTime: start + 15_000,
      });
      returned = true;
    })();

    await advance(5 * minute);
    expect(returned).toBe(false);
    expect(runs).toHaveLength(1);

    // An event during the invocation leaves the running alarm alone, so the
    // platform delivers it again if the object dies.
    machine.send({ type: 'PAUSE' });
    expect(setAlarm).not.toHaveBeenCalled();
    expect(deleteAlarm).not.toHaveBeenCalled();

    runs[0]?.pending.resolve(5);
    await invocation;
    expect(returned).toBe(true);
    expect(machine.snapshot?.value).toBe('finished');
  });

  it('hands the invocation off before the wall-time limit and is joined by the next alarm', async () => {
    const { storage, machine, runs } = importer(new FakeStorage(), {
      alarmHandoffMs: 2 * minute,
    });

    machine.start();
    machine.send({ type: 'START' });
    await advance(15_000);
    let returned = 0;

    // While its handler runs, the platform reports the alarm as unset.
    const getAlarm = vi.spyOn(storage, 'getAlarm').mockResolvedValue(null);

    const alarmed = async () => {
      await machine.alarm();
      returned += 1;
    };

    void alarmed();

    await advance(2 * minute);
    getAlarm.mockRestore();
    expect(returned).toBe(1);
    expect(storage.alarmAt).toBe(start + 15_000 + 2 * minute + 15_000);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.signal.aborted).toBe(false);

    await advance(15_000);

    const joined = alarmed();

    await advance(minute);
    expect(returned).toBe(1);

    runs[0]?.pending.resolve(5);
    await joined;
    expect(returned).toBe(2);
    expect(runs).toHaveLength(1);
  });
});
