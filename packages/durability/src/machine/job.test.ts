import { createAsyncLogic, setup, types } from 'xstate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NonRetryableError } from '../errors';
import { DurabilityOutbox, type QueuedOutboxEntry } from '../outbox/index';
import { DurabilityScheduler } from '../scheduler/index';
import { contextFor, FakeStorage } from '../test-fakes';
import { DurabilityMachine } from './index';
import {
  advance,
  deferred,
  evict,
  flush,
  rows,
  start,
  storedTimers,
  useFakeClock,
  type Deferred,
} from './test-support';

beforeEach(useFakeClock);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const minute = 60_000;

type Registration = {
  state: 'ready' | 'paused' | 'finished';
  startNow: boolean;
};

type RunResult = { needsUndo: boolean };

/** What the job tells its coordinator, in one channel in queue mode. */
type CoordinatorMessage =
  | { kind: 'register' }
  | { kind: 'requestSlot' }
  | { kind: 'releaseSlots' }
  | { kind: 'report'; status: string }
  | { kind: 'remove' };

/** The coordinator answers a registration; every other message has no reply. */
type CoordinatorReply = Registration | undefined;

/**
 * A long-running job: registration with a coordinator, admission to a slot,
 * a run that spans many requests and alarm invocations, pausing, parking
 * while a step of the run sleeps, undoing, retention and removal. The
 * machine only decides: what it tells the coordinator its actions stage in
 * an outbox in queue mode, and the coordinator's replies come back as
 * events.
 */
const jobMachine = setup({
  schemas: {
    context: types<{
      registerAs: 'ready' | 'paused' | 'cancelled';
      slotRequested: boolean;
      retries: number;
      idleGraces: number;
      undo: boolean;
      outcome?: string;
    }>(),
    events: {
      REGISTERED: types<Registration>(),
      REGISTRATION_REFUSED: types<{}>(),
      PAUSE: types<{}>(),
      RESUME: types<{}>(),
      CANCEL: types<{ undo?: boolean }>(),
      DELETE: types<{}>(),
      SLOT_GRANTED: types<{}>(),
      BUSY: types<{}>(),
      IDLE: types<{}>(),
      WAKE: types<{}>(),
      'durability.interrupted': types<{ actorId: string }>(),
    },
  },
  // Replaced by the fixture with ones that stage the message and write the
  // job's own rows.
  actions: {
    tellCoordinator: (_message: CoordinatorMessage): void => undefined,
    recordPaused: (): void => undefined,
    recordResumed: (): void => undefined,
  },
  guards: { stepSleeping: (): boolean => false },
  // Replaced by the fixture with ones the test settles.
  actors: {
    run: createAsyncLogic<RunResult>({
      run: () => new Promise<RunResult>(() => undefined),
    }),
    undo: createAsyncLogic<void>({
      run: () => new Promise<void>(() => undefined),
    }),
  },
  delays: {
    slotRecheck: minute,
    grace: 5 * minute,
    retryDelay: 5_000,
    undoSafety: 10 * minute,
    retention: 60 * minute,
  },
}).createMachine({
  id: 'job',
  version: '1',
  initial: 'registering',
  context: {
    registerAs: 'ready',
    slotRequested: false,
    retries: 0,
    idleGraces: 0,
    undo: false,
  },
  states: {
    registering: {
      entry: ({ actions }, enq) => {
        enq(actions.tellCoordinator, { kind: 'register' });
      },
      on: {
        REGISTERED: ({ context, event }) => {
          if (
            event.state === 'finished' ||
            context.registerAs === 'cancelled'
          ) {
            return { target: 'finished', context: { outcome: 'cancelled' } };
          }

          if (event.state === 'paused' || context.registerAs === 'paused') {
            return { target: 'working.paused' };
          }

          if (event.startNow) {
            return { target: 'working.running' };
          }

          // Registering already asked for a slot.
          return {
            target: 'working.admission',
            context: { slotRequested: true },
          };
        },
        REGISTRATION_REFUSED: {
          target: 'finished',
          context: { outcome: 'refused' },
        },
        PAUSE: { context: { registerAs: 'paused' } },
        CANCEL: { context: { registerAs: 'cancelled' } },
      },
    },
    working: {
      initial: 'admission',
      exit: ({ actions }, enq) => {
        enq(actions.tellCoordinator, { kind: 'releaseSlots' });
      },
      on: {
        CANCEL: ({ event }) => {
          if (event.undo === true) {
            return { target: '.undoing', context: { outcome: 'cancelled' } };
          }

          return { target: '#job.finished', context: { outcome: 'cancelled' } };
        },
        DELETE: { target: '#job.removed' },
      },
      states: {
        admission: {
          entry: ({ context, actions }, enq) => {
            if (!context.slotRequested) {
              enq(actions.tellCoordinator, { kind: 'requestSlot' });
            }

            enq(actions.tellCoordinator, { kind: 'report', status: 'queued' });
          },
          on: {
            SLOT_GRANTED: ({ context }) => ({
              target: context.undo ? 'undoing' : 'running',
            }),
          },
          after: {
            slotRecheck: {
              target: 'admission',
              reenter: true,
              context: { slotRequested: false },
            },
          },
        },
        running: {
          entry: ({ actions }, enq) => {
            enq(actions.tellCoordinator, { kind: 'report', status: 'running' });
          },
          invoke: {
            id: 'run',
            src: 'run',
            onDone: ({ event }) => {
              if (event.output.needsUndo) {
                return {
                  target: 'undoing',
                  context: { undo: true, outcome: 'errored' },
                };
              }

              return {
                target: '#job.finished',
                context: { outcome: 'complete' },
              };
            },
            onError: ({ context }) => {
              if (context.retries < 2) {
                return {
                  target: 'backoff',
                  context: { retries: context.retries + 1 },
                };
              }

              return {
                target: '#job.finished',
                context: { outcome: 'errored' },
              };
            },
          },
          initial: 'busy',
          states: {
            busy: {
              on: {
                IDLE: { target: 'idle' },
                PAUSE: { target: 'draining' },
              },
            },
            idle: {
              timeout: 'grace',
              onTimeout: ({ context, guards }) => {
                if (guards.stepSleeping()) {
                  return { target: '#job.working.parked' };
                }

                if (context.idleGraces < 1) {
                  return {
                    target: '#job.working.running',
                    reenter: true,
                    context: { idleGraces: context.idleGraces + 1 },
                  };
                }

                return {
                  target: '#job.finished',
                  context: { outcome: 'stuck' },
                };
              },
              on: {
                BUSY: { target: 'busy' },
                PAUSE: { target: '#job.working.paused' },
              },
            },
            draining: {
              on: {
                IDLE: { target: '#job.working.paused' },
                RESUME: { target: 'busy' },
                // A run that was draining for a pause is not started again:
                // no attempt can be in flight in an object that just woke up.
                'durability.interrupted': { target: '#job.working.paused' },
              },
            },
          },
        },
        backoff: {
          timeout: 'retryDelay',
          onTimeout: { target: 'running' },
        },
        parked: {
          entry: ({ actions }, enq) => {
            enq(actions.tellCoordinator, { kind: 'report', status: 'waiting' });
          },
          on: {
            WAKE: { target: 'admission' },
            PAUSE: { target: 'paused' },
          },
        },
        paused: {
          entry: ({ actions }, enq) => {
            enq(actions.recordPaused);
            enq(actions.tellCoordinator, { kind: 'report', status: 'paused' });
          },
          exit: ({ actions }, enq) => {
            enq(actions.recordResumed);
          },
          on: {
            RESUME: {
              target: 'admission',
              context: { slotRequested: false },
            },
          },
        },
        undoing: {
          invoke: {
            id: 'undo',
            src: 'undo',
            onDone: { target: '#job.finished' },
          },
          after: { undoSafety: { target: 'undoing', reenter: true } },
        },
      },
    },
    finished: {
      entry: ({ context, actions }, enq) => {
        enq(actions.tellCoordinator, {
          kind: 'report',
          status: context.outcome ?? 'complete',
        });
      },
      timeout: 'retention',
      onTimeout: { target: 'removed' },
      on: { DELETE: { target: 'removed' } },
    },
    removed: {
      type: 'final',
      entry: ({ actions }, enq) => {
        enq(actions.tellCoordinator, { kind: 'remove' });
      },
    },
  },
});

const stateTimeout = (stateId: string): string =>
  JSON.stringify({ event: { type: 'xstate.timeout.state', stateId } });

const delayedTransition = (delay: string, stateId: string): string =>
  JSON.stringify({ event: { type: 'xstate.after', delay, stateId } });

/**
 * The job's own rows, beside the machine's: whether it is paused, written by
 * the machine's actions, and whether a step of its run is sleeping, which a
 * transition of the machine reads.
 */
const jobNotes = (storage: FakeStorage) => {
  storage.sql.exec(
    'CREATE TABLE IF NOT EXISTS job_notes (name TEXT PRIMARY KEY) WITHOUT ROWID'
  );

  return {
    add: (name: 'paused' | 'stepSleeping') =>
      void storage.sql.exec(
        'INSERT OR IGNORE INTO job_notes (name) VALUES (?)',
        name
      ),
    remove: (name: 'paused' | 'stepSleeping') =>
      void storage.sql.exec('DELETE FROM job_notes WHERE name = ?', name),
    has: (name: 'paused' | 'stepSleeping') =>
      storage.sql.exec('SELECT 1 FROM job_notes WHERE name = ?', name).toArray()
        .length > 0,
  };
};

type CoordinatorAnswer = (
  entry: QueuedOutboxEntry<CoordinatorMessage>
) => CoordinatorReply | Promise<CoordinatorReply>;

/** How the coordinator answers a kind of message, where a test decides it. */
type CoordinatorAnswers = Partial<
  Record<CoordinatorMessage['kind'], CoordinatorAnswer>
>;

const answerAtOnce: CoordinatorAnswer = ({ value: message }) =>
  message.kind === 'register' ? { state: 'ready', startNow: false } : undefined;

const describeMessage = (message: CoordinatorMessage): string =>
  message.kind === 'report' ? `report ${message.status}` : message.kind;

type Run = { signal: AbortSignal; pending: Deferred<RunResult> };

/**
 * One object instance: the job machine and its stream to the coordinator on
 * one scheduler, the job's own rows, what the coordinator received and the
 * runs and undos the test settles.
 */
const job = (storage = new FakeStorage(), answers: CoordinatorAnswers = {}) => {
  const scheduler = new DurabilityScheduler({
    context: contextFor(storage),
    liveTimers: true,
  });

  const notes = jobNotes(storage);
  const received: string[] = [];
  const runs: Run[] = [];
  const undos: Array<Deferred<void>> = [];

  const toCoordinator = new DurabilityOutbox<
    CoordinatorMessage,
    CoordinatorReply
  >({
    scheduler,
    mode: 'queue',
    deliver: (entry) => {
      received.push(describeMessage(entry.value));

      return (answers[entry.value.kind] ?? answerAtOnce)(entry);
    },
    onDelivered: ({ value: message }, reply) => {
      if (message.kind === 'register' && reply !== undefined) {
        machine.send({ type: 'REGISTERED', ...reply });
      }
    },
    onDeadLettered: ({ value: message }) => {
      if (message.kind === 'register') {
        machine.send({ type: 'REGISTRATION_REFUSED' });
      }
    },
  });

  const machine: DurabilityMachine<typeof jobMachine> = new DurabilityMachine({
    scheduler,
    machine: jobMachine.provide({
      actions: {
        tellCoordinator: (message) => {
          toCoordinator.stageSync(machine.idempotencyKey(), message);
        },
        recordPaused: () => notes.add('paused'),
        recordResumed: () => notes.remove('paused'),
      },
      guards: { stepSleeping: () => notes.has('stepSleeping') },
      actors: {
        run: createAsyncLogic<RunResult>({
          run: ({ signal }) => {
            const pending = deferred<RunResult>();
            runs.push({ signal, pending });

            return pending.promise;
          },
        }),
        undo: createAsyncLogic<void>({
          run: () => {
            const pending = deferred();
            undos.push(pending);

            return pending.promise;
          },
        }),
      },
    }),
    destroyOnDone: 'afterDeliveries',
  });

  return { storage, machine, notes, received, runs, undos };
};

/** A job whose run has started. */
const running = async (storage = new FakeStorage()) => {
  const started = job(storage, {
    register: () => ({ state: 'ready', startNow: true }),
  });

  started.machine.start();
  await flush();

  return started;
};

const state = (machine: DurabilityMachine<typeof jobMachine>) =>
  machine.snapshot?.value;

const undelivered = (storage: FakeStorage) =>
  rows(storage, 'durability_outbox_queue').length;

describe('a long-running job from start to removal', () => {
  it('registers, is admitted, runs, finishes, is retained and removes itself', async () => {
    const { storage, machine, received, runs } = job();

    machine.start();
    expect(state(machine)).toBe('registering');
    await flush();

    expect(state(machine)).toEqual({ working: 'admission' });
    // Registering asked for the slot, so admission does not ask again.
    expect(received).toEqual(['register', 'report queued']);

    expect(machine.send({ type: 'PAUSE' }).accepted).toBe(false);
    machine.send({ type: 'SLOT_GRANTED' });
    await flush();

    expect(state(machine)).toEqual({ working: { running: 'busy' } });
    expect(runs).toHaveLength(1);

    machine.send({ type: 'IDLE' });
    expect(storedTimers(storage)).toEqual([
      stateTimeout('job.working.running.idle'),
    ]);
    machine.send({ type: 'BUSY' });
    expect(storedTimers(storage)).toEqual([]);

    runs[0]?.pending.resolve({ needsUndo: false });
    await flush();

    expect(state(machine)).toBe('finished');
    expect(machine.snapshot?.context.outcome).toBe('complete');
    expect(received).toEqual([
      'register',
      'report queued',
      'report running',
      'releaseSlots',
      'report complete',
    ]);
    expect(storedTimers(storage)).toEqual([stateTimeout('job.finished')]);
    expect(storage.alarmAt).toBe(start + 60 * minute);

    await advance(60 * minute);
    // Fake timers run a zero-delay timer set while timers fire a millisecond
    // later: the removal the retention's end staged is delivered a
    // millisecond after it, and the storage is deleted one after that.
    await advance(2);
    expect(received).toEqual([
      'register',
      'report queued',
      'report running',
      'releaseSlots',
      'report complete',
      'remove',
    ]);
    expect(machine.snapshot?.status).toBe('done');
    expect(
      storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray()
    ).toEqual([]);
    expect(storage.alarmAt).toBeNull();
  });

  it.each([
    [
      { state: 'ready', startNow: true },
      undefined,
      { working: { running: 'busy' } },
    ],
    [{ state: 'paused', startNow: false }, undefined, { working: 'paused' }],
    [{ state: 'finished', startNow: false }, undefined, 'finished'],
    [{ state: 'ready', startNow: true }, 'PAUSE', { working: 'paused' }],
    [{ state: 'ready', startNow: true }, 'CANCEL', 'finished'],
  ] as const)(
    'branches on the registration reply %j after %s',
    async (reply, before, expected) => {
      const registration = deferred<Registration>();

      const { machine } = job(new FakeStorage(), {
        register: () => registration.promise,
      });

      machine.start();
      await flush();

      const accepted =
        before === undefined || machine.send({ type: before }).accepted;

      expect(accepted).toBe(true);
      registration.resolve(reply);
      await flush();

      expect(state(machine)).toEqual(expected);
    }
  );

  it('finishes without running when the coordinator refuses the registration for good', async () => {
    const { machine, received, runs } = job(new FakeStorage(), {
      register: () => {
        throw new NonRetryableError('unknown job');
      },
    });

    machine.start();
    await flush();

    expect(state(machine)).toBe('finished');
    expect(machine.snapshot?.context.outcome).toBe('refused');
    expect(received).toEqual(['register', 'report refused']);
    expect(runs).toEqual([]);
  });

  it('asks for a slot again each time the admission recheck re-enters the state', async () => {
    const { storage, machine, received } = job();
    machine.start();
    await flush();

    expect(storedTimers(storage)).toEqual([
      delayedTransition('slotRecheck', 'job.working.admission'),
    ]);

    await advance(minute);
    expect(state(machine)).toEqual({ working: 'admission' });

    // The second recheck's messages are delivered a millisecond after it,
    // as in the first test.
    await advance(minute + 1);
    expect(received).toEqual([
      'register',
      'report queued',
      'requestSlot',
      'report queued',
      'requestSlot',
      'report queued',
    ]);
  });

  it('drains before pausing, records the pause in its own row, and resumes through admission', async () => {
    const { machine, notes, received, runs } = await running();

    machine.send({ type: 'PAUSE' });
    expect(state(machine)).toEqual({ working: { running: 'draining' } });
    expect(runs[0]?.signal.aborted).toBe(false);

    machine.send({ type: 'IDLE' });
    expect(state(machine)).toEqual({ working: 'paused' });
    expect(notes.has('paused')).toBe(true);
    await flush();
    expect(runs[0]?.signal.aborted).toBe(true);

    await advance(60 * minute);
    expect(state(machine)).toEqual({ working: 'paused' });

    machine.send({ type: 'RESUME' });
    expect(state(machine)).toEqual({ working: 'admission' });
    expect(notes.has('paused')).toBe(false);
    await flush();

    expect(received).toEqual([
      'register',
      'report running',
      'report paused',
      'requestSlot',
      'report queued',
    ]);
  });

  it('parks when idle while a step sleeps and is woken when the sleep ends', async () => {
    const { storage, machine, notes, received, runs } = await running();
    notes.add('stepSleeping');
    machine.send({ type: 'IDLE' });

    await advance(5 * minute);
    expect(state(machine)).toEqual({ working: 'parked' });
    expect(runs[0]?.signal.aborted).toBe(true);

    // A parked job holds no alarm: whatever tracks the sleep wakes it.
    await advance(25 * minute);
    expect(state(machine)).toEqual({ working: 'parked' });
    expect(storage.alarmAt).toBeNull();

    notes.remove('stepSleeping');
    machine.send({ type: 'WAKE' });
    await flush();

    expect(state(machine)).toEqual({ working: 'admission' });
    expect(received).toEqual([
      'register',
      'report running',
      'report waiting',
      'requestSlot',
      'report queued',
    ]);
  });

  it('re-enters the run when idle with nothing pending, then gives up', async () => {
    const { machine, runs } = await running();
    machine.send({ type: 'IDLE' });

    await advance(5 * minute);
    expect(state(machine)).toEqual({ working: { running: 'busy' } });
    expect(runs).toHaveLength(2);
    expect(runs[0]?.signal.aborted).toBe(true);
    expect(machine.snapshot?.context.idleGraces).toBe(1);

    machine.send({ type: 'IDLE' });
    await advance(5 * minute);
    expect(state(machine)).toBe('finished');
    expect(machine.snapshot?.context.outcome).toBe('stuck');
  });

  it('backs off and runs again after a failed run, up to its limit', async () => {
    const { machine, runs } = await running();

    for (const attempt of [1, 2]) {
      runs[runs.length - 1]?.pending.reject(new Error('crashed'));
      // eslint-disable-next-line no-await-in-loop
      await flush();
      expect(state(machine)).toEqual({ working: 'backoff' });

      // eslint-disable-next-line no-await-in-loop
      await advance(5_000);
      expect(state(machine)).toEqual({ working: { running: 'busy' } });
      expect(runs).toHaveLength(attempt + 1);
    }

    runs[2]?.pending.reject(new Error('crashed'));
    await flush();
    expect(state(machine)).toBe('finished');
    expect(machine.snapshot?.context.outcome).toBe('errored');
  });

  it('takes a transition of the parent state from any of its children', async () => {
    const { storage, machine, received, runs } = await running();
    machine.send({ type: 'IDLE' });

    machine.send({ type: 'CANCEL' });
    await flush();

    expect(state(machine)).toBe('finished');
    expect(runs[0]?.signal.aborted).toBe(true);
    expect(storedTimers(storage)).toEqual([stateTimeout('job.finished')]);
    expect(received).toEqual([
      'register',
      'report running',
      'releaseSlots',
      'report cancelled',
    ]);
  });

  it('undoes before finishing when asked to', async () => {
    const { machine, runs, undos } = await running();

    machine.send({ type: 'CANCEL', undo: true });
    await flush();

    expect(state(machine)).toEqual({ working: 'undoing' });
    expect(runs[0]?.signal.aborted).toBe(true);
    expect(undos).toHaveLength(1);

    undos[0]?.resolve();
    await flush();
    expect(state(machine)).toBe('finished');
  });

  it("never delivers what a transition staged when the caller's transaction rolls it back", async () => {
    const { storage, machine, received, runs } = job();
    machine.start();
    await flush();

    expect(() =>
      storage.transactionSync(() => {
        machine.send({ type: 'SLOT_GRANTED' });
        throw new Error('rolled back');
      })
    ).toThrow('rolled back');

    await advance(minute - 1);

    expect(state(machine)).toEqual({ working: 'admission' });
    expect(runs).toEqual([]);
    expect(undelivered(storage)).toBe(0);
    expect(received).toEqual(['register', 'report queued']);
  });
});

describe('a long-running job across evictions', () => {
  it('registers again when evicted before the registration was answered', async () => {
    const first = job(new FakeStorage(), {
      register: () => deferred<Registration>().promise,
    });

    first.machine.start();
    await flush();
    evict();

    const second = job(first.storage);
    await second.machine.alarm();
    await flush();

    expect(first.received).toEqual(['register']);
    expect(second.received).toEqual(['register', 'report queued']);
    expect(state(second.machine)).toEqual({ working: 'admission' });
  });

  it('refuses the registration reply that comes again once it was admitted', async () => {
    const keys: string[] = [];
    const late = deferred<Registration>();

    const first = job(new FakeStorage(), {
      register: ({ key }) => {
        keys.push(key);

        return late.promise;
      },
    });

    first.machine.start();
    await flush();
    evict();

    const second = job(first.storage, {
      register: ({ key }) => {
        keys.push(key);

        return { state: 'ready', startNow: false };
      },
    });

    await second.machine.alarm();
    await flush();
    expect(state(second.machine)).toEqual({ working: 'admission' });
    expect(keys).toEqual([expect.any(String), keys[0]]);

    // The first instance's delivery answers after all; its entry is gone.
    late.resolve({ state: 'ready', startNow: true });
    await flush();
    expect(state(second.machine)).toEqual({ working: 'admission' });

    // The same reply handed to the machine again is refused and stages nothing.
    const again = second.machine.send({
      type: 'REGISTERED',
      state: 'ready',
      startNow: false,
    });

    expect(again.accepted).toBe(false);
    expect(state(second.machine)).toEqual({ working: 'admission' });
    expect(undelivered(second.storage)).toBe(0);
    expect(second.received).toEqual(['register', 'report queued']);
  });

  it('starts the run again when evicted while it was busy', async () => {
    const first = await running();
    evict();

    const second = job(first.storage);
    await flush();

    expect(state(second.machine)).toEqual({ working: { running: 'busy' } });
    expect(second.runs).toHaveLength(1);
    expect(second.runs[0]?.signal.aborted).toBe(false);
    expect(second.received).toEqual([]);
  });

  it('parks instead of starting the run when the idle grace passed while evicted', async () => {
    const first = await running();
    first.notes.add('stepSleeping');
    first.machine.send({ type: 'IDLE' });
    await flush();
    evict();
    vi.setSystemTime(start + 6 * minute);

    const second = job(first.storage);
    await second.machine.alarm();
    await flush();

    expect(state(second.machine)).toEqual({ working: 'parked' });
    expect(second.runs).toEqual([]);
    expect(second.received).toEqual(['report waiting']);
  });

  it('goes to paused without starting the run when evicted while draining', async () => {
    const first = await running();
    first.machine.send({ type: 'PAUSE' });
    await flush();
    evict();

    const second = job(first.storage);
    await second.machine.alarm();
    await flush();

    expect(state(second.machine)).toEqual({ working: 'paused' });
    expect(second.runs).toEqual([]);
    expect(second.notes.has('paused')).toBe(true);
  });

  it('stays paused across an eviction, then resumes and parks while a step sleeps', async () => {
    const first = await running();
    first.notes.add('stepSleeping');
    first.machine.send({ type: 'PAUSE' });
    first.machine.send({ type: 'IDLE' });
    await flush();
    evict();
    vi.setSystemTime(start + 60 * minute);

    const second = job(first.storage);
    await second.machine.alarm();
    expect(state(second.machine)).toEqual({ working: 'paused' });
    expect(second.notes.has('paused')).toBe(true);

    second.machine.send({ type: 'RESUME' });
    second.machine.send({ type: 'SLOT_GRANTED' });
    second.machine.send({ type: 'IDLE' });
    await advance(5 * minute);
    expect(state(second.machine)).toEqual({ working: 'parked' });
    expect(second.notes.has('paused')).toBe(false);

    second.machine.send({ type: 'WAKE' });
    expect(state(second.machine)).toEqual({ working: 'admission' });
  });

  it('delivers the messages left undelivered in their order after an eviction', async () => {
    const first = job(new FakeStorage(), {
      register: () => ({ state: 'ready', startNow: true }),
      report: () => new Promise<undefined>(() => undefined),
    });

    first.machine.start();
    await flush();
    first.runs[0]?.pending.resolve({ needsUndo: false });
    await flush();

    expect(state(first.machine)).toBe('finished');
    expect(first.received).toEqual(['register', 'report running']);
    expect(undelivered(first.storage)).toBe(3);
    evict();

    const second = job(first.storage);
    await second.machine.alarm();
    await flush();

    expect(second.received).toEqual([
      'report running',
      'releaseSlots',
      'report complete',
    ]);
    expect(undelivered(first.storage)).toBe(0);
  });
});
