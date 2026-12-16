import type {
  AnyStateMachine,
  EventFromLogic,
  EventObject,
  InputFrom,
  SnapshotFrom,
} from 'xstate';
import * as v from 'valibot';
import { traceLifecycle, traceMethods } from '../dev.js';
import { MachineNotStartedError, reportFailure } from '../errors.js';
import {
  migrateCapability,
  type DurabilityMigrationResult,
} from '../migrations.js';
import { isFunction, isNonEmptyString } from '../predicates.js';
import { engineFor } from '../scheduler/index.js';
import type { DurableTable } from '../storage.js';
import { ActorRunner } from './actors.js';
import { Committer } from './commit.js';
import type {
  AfterCommitTask,
  LoadedInstance,
  MachineModules,
} from './concepts.js';
import { eventSchema, reservedEventPrefixes } from './events.js';
import { defaultKey, Instances, publicKey } from './instances.js';
import { lifecycleEmitter } from './lifecycle.js';
import { durabilityMachineMigrations } from './migrations.js';
import { parseOptions } from './options.js';
import { earliestTimer, machineKeys } from './store.js';
import { failedDeliveryRetryMs, fireDueTimers } from './timers.js';
import { Transitions } from './transitions.js';
import type {
  DurabilityMachineConfig,
  DurabilityMachineEvent,
  MachineChange,
  MachineInstance,
  MachineSendResult,
} from './types.js';

export type {
  DurabilityMachineConfig,
  DurabilityMachineEvent,
  MachineChange,
  MachineInstance,
  MachineInterruptedEvent,
  MachineSendResult,
} from './types.js';

export {
  MachineActionError,
  MachineNotStartedError,
  MachineSnapshotError,
  MachineTransitionInProgressError,
  MachineUnsupportedError,
} from '../errors.js';

export { durabilityMachineMigrations } from './migrations.js';

const machinesTable: DurableTable = { name: 'durability_machines', key: 'key' };

/** A pending time that is due whenever it is looked at. */
const alreadyDue = 0;

const earliest = (...times: Array<number | undefined>): number | undefined => {
  const known = times.filter((time) => time !== undefined);

  return known.length === 0 ? undefined : Math.min(...known);
};

/**
 * Runs an XState machine durably in a Durable Object. The helper is the
 * host: it stores the snapshot, applies each event in one synchronous
 * commit, and carries out what XState leaves to its host. The machine's own
 * actions run inside that commit; its timers are kept in the stored
 * snapshot and fired by the scheduler; the actors its states invoke run in
 * memory for as long as their state is active.
 *
 * @example
 * ```ts
 * class Order extends DurableObject<Env> {
 *   private readonly order = new DurabilityMachine({
 *     context: this.ctx,
 *     machine: orderMachine,
 *   });
 *
 *   pay() {
 *     return this.order.send({ type: 'PAY' }).accepted;
 *   }
 *
 *   alarm(info?: AlarmInvocationInfo) {
 *     return this.order.alarm(info);
 *   }
 * }
 * ```
 */
export class DurabilityMachine<TMachine extends AnyStateMachine> {
  readonly #modules: MachineModules;
  readonly #actors: ActorRunner;
  readonly #subscribers = new Set<(change: MachineChange<TMachine>) => void>();
  #stopped = false;

  constructor(config: DurabilityMachineConfig<TMachine>) {
    const options = parseOptions(config);
    const engine = engineFor(config);

    const emit = lifecycleEmitter(
      traceLifecycle(
        engine.emitter<DurabilityMachineEvent>(config.onLifecycleEvent)
      )
    );

    engine.migrateSchema('machine', durabilityMachineMigrations);

    const instances = new Instances(engine, options, {
      performTask: (instance, task) => this.#performTask(instance, task),
      deliverActorEvent: (instance, event) =>
        this.#deliverActorEvent(instance, event),
      scheduleTimer: (source, timer, delayMs) =>
        committer.scheduleTimer(source, timer, delayMs),
      cancelTimer: (source, timer) => committer.cancelTimer(source, timer),
      inspect:
        options.inspect === undefined
          ? undefined
          : (event) => transitions.inspect(event),
      afterCheck: () => this.#actors.checkIdle(),
    });

    const committer = new Committer(instances, options);

    const transitions = new Transitions(
      engine,
      options,
      instances,
      committer,
      emit
    );

    this.#modules = {
      engine,
      options,
      instances,
      committer,
      transitions,
      emit,
    };
    this.#actors = new ActorRunner(this.#modules);

    engine.registerChannel({
      table: machinesTable,
      channelTables: ['durability_machine_timers'],
      channel: options.channel,
      helper: 'DurabilityMachine',
      runDue: (now) => this.#runDue(now),
      nextPendingAt: (sql) => this.#nextPendingAt(sql),
      nextTimerAt: (sql) => this.#nextTimerAt(sql),
      stop: () => this.#stop(),
    });
  }

  /** Applies or reverts the machine schema; see {@link migrateCapability}. */
  static migrate(
    context: Pick<DurableObjectState, 'storage'>,
    target?: string | null
  ): DurabilityMigrationResult {
    return migrateCapability(
      context.storage,
      'machine',
      durabilityMachineMigrations,
      target
    );
  }

  /** Runs due work for every helper on the object and re-arms the alarm. */
  alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
    return this.#modules.engine.alarm(alarmInfo);
  }

  /** The default instance's snapshot; `undefined` before `start()`. */
  get snapshot(): SnapshotFrom<TMachine> | undefined {
    return this.#snapshotOf(defaultKey);
  }

  /**
   * Enters the machine's initial state if the default instance has no stored
   * snapshot, and returns the snapshot either way.
   */
  start(
    ...input: undefined extends InputFrom<TMachine>
      ? [input?: InputFrom<TMachine>]
      : [input: InputFrom<TMachine>]
  ): SnapshotFrom<TMachine> {
    return this.#start(defaultKey, input[0]);
  }

  /**
   * Applies one event to the default instance. The new snapshot, with its
   * timers, and everything the machine's actions write are committed in one
   * synchronous commit that joins what the caller wrote in the same turn. An
   * event the machine has no transition for in its current state is returned
   * as not accepted.
   */
  send(event: EventFromLogic<TMachine>): MachineSendResult<TMachine> {
    return this.#send(defaultKey, event);
  }

  /**
   * The idempotency key of the action of the machine that is running, for
   * what the action hands to something that deduplicates, such as the entry
   * it stages in an outbox. Only an action can ask.
   */
  idempotencyKey(): string {
    return this.#modules.committer.idempotencyKey();
  }

  /** The instance stored under `key`, which need not exist yet. */
  instance(key: string): MachineInstance<TMachine> {
    if (!isNonEmptyString(key)) {
      throw new TypeError('Machine instance keys must be non-empty strings');
    }

    const { instances, transitions } = this.#modules;

    const instance: MachineInstance<TMachine> = {
      key,
      snapshot: undefined,
      start: (...input) => this.#start(key, input[0]),
      send: (event) => this.#send(key, event),
      delete: () => transitions.delete(instances.load(key)),
    };

    // Read on every access, so the handle never holds a stale snapshot.
    Object.defineProperty(instance, 'snapshot', {
      get: () => this.#snapshotOf(key),
      enumerable: true,
    });

    return instance;
  }

  /** The keys of the stored keyed instances. */
  keys(): string[] {
    const { engine, options } = this.#modules;

    return machineKeys(engine.sql, options.channel).filter(
      (key) => key !== defaultKey
    );
  }

  /**
   * Calls `listener` after each committed change of any instance's state,
   * once the commit is known to stand, and returns a function that stops it.
   * In memory only.
   */
  subscribe(listener: (change: MachineChange<TMachine>) => void): () => void {
    if (!isFunction(listener)) {
      throw new TypeError('listener must be a function');
    }

    this.#subscribers.add(listener);

    return () => {
      this.#subscribers.delete(listener);
    };
  }

  #snapshotOf(key: string): SnapshotFrom<TMachine> | undefined {
    // SAFETY: every snapshot of an instance comes from the machine the
    // helper was constructed with, which is TMachine.
    return this.#modules.instances.load(key).snapshot as
      | SnapshotFrom<TMachine>
      | undefined;
  }

  #started(instance: LoadedInstance): SnapshotFrom<TMachine> {
    if (instance.snapshot === undefined) {
      throw new MachineNotStartedError(publicKey(instance.key));
    }

    // SAFETY: as in #snapshotOf.
    return instance.snapshot as SnapshotFrom<TMachine>;
  }

  #start(key: string, input: unknown): SnapshotFrom<TMachine> {
    const instance = this.#modules.instances.load(key);
    this.#modules.transitions.start(instance, input);

    return this.#started(instance);
  }

  #send(key: string, event: EventObject): MachineSendResult<TMachine> {
    const parsed = v.parse(eventSchema, event);

    if (
      reservedEventPrefixes.some((prefix) => parsed.type.startsWith(prefix))
    ) {
      throw new TypeError(
        `Events of type "${parsed.type}" are sent by the machine itself`
      );
    }

    const instance = this.#modules.instances.load(key);

    const accepted = this.#modules.transitions.apply(
      instance,
      parsed,
      'application'
    );

    return { accepted, snapshot: this.#started(instance) };
  }

  /**
   * Applies what a running child actor sent its machine: its result, its
   * error, or an event of its own.
   */
  #deliverActorEvent(instance: LoadedInstance, event: EventObject): void {
    const { engine, transitions, instances, options } = this.#modules;

    // An actor can send from inside one of the machine's own actions. Its
    // event then waits for the transition to end.
    if (transitions.transitioning) {
      queueMicrotask(() => this.#deliverActorEvent(instance, event));

      return;
    }

    try {
      transitions.apply(instance, event, 'helper');
    } catch (error) {
      reportFailure(
        'durability.machine.actor_event_failed',
        { machine: options.machine.id, eventType: event.type },
        error
      );

      // The event is lost, and with it what the actors did since the stored
      // snapshot: they are stopped and started again from it, after a wait.
      instances.reload(instance, Date.now() + failedDeliveryRetryMs);
      engine.refreshEarlyAlarm();
    }

    this.#actors.checkIdle();
  }

  /** Carries out one task of a commit that is confirmed. */
  #performTask(instance: LoadedInstance, task: AfterCommitTask): void {
    switch (task.kind) {
      case 'emit': {
        this.#modules.emit(instance.key, task.event);

        return;
      }

      case 'notifySubscribers': {
        // SAFETY: as in #snapshotOf, both snapshots come from the machine.
        this.#notifySubscribers({
          key: publicKey(instance.key),
          snapshot: task.next,
          previous: task.previous,
          event: task.event,
        } as MachineChange<TMachine>);

        return;
      }

      case 'actorEffect': {
        this.#actors.carryOut(instance, task.effect);

        return;
      }

      case 'inspect': {
        this.#modules.options.inspect?.(task.event);

        return;
      }

      default: {
        this.#actors.stopActors(instance.key, task.snapshot);
      }
    }
  }

  #notifySubscribers(change: MachineChange<TMachine>): void {
    for (const listener of this.#subscribers) {
      try {
        listener(change);
      } catch (error) {
        reportFailure(
          'durability.machine.subscriber_failed',
          { machine: this.#modules.options.machine.id },
          error
        );
      }
    }
  }

  /**
   * The scheduler's call for the machine's due work: timers first, then the
   * child actors an eviction cut off. It returns once no child actor is
   * running, which keeps the alarm invocation open, and with it the object
   * in memory, for as long as one is.
   */
  async #runDue(now: number): Promise<void> {
    if (this.#stopped) {
      return;
    }

    if (this.#destroyIsDue()) {
      await this.#modules.engine.destroy();

      return;
    }

    fireDueTimers(this.#modules, now);
    this.#actors.restartInterrupted(now);

    // The scheduler sets its in-memory timer again when this returns, which
    // can be long after: until then the machine's next timer needs it set.
    this.#modules.engine.refreshEarlyAlarm();

    await this.#actors.settled();
  }

  /**
   * When the object must next be awake for the machine, which is what the
   * alarm is set for. A stored child actor needs an alarm close by for as
   * long as it is stored: inside an alarm invocation the platform's
   * redelivery covers it, and outside one this is the alarm that adopts it.
   */
  #nextPendingAt(sql: SqlStorage): number | undefined {
    if (this.#stopped) {
      return undefined;
    }

    const { instances, options } = this.#modules;

    if (this.#destroyIsDue() || instances.keysWithLiveWork().size > 0) {
      return alreadyDue;
    }

    return earliestTimer(sql, options.channel);
  }

  /** When the machine next has work to start that is not already running. */
  #nextTimerAt(sql: SqlStorage): number | undefined {
    if (this.#destroyIsDue()) {
      return alreadyDue;
    }

    const { instances, options } = this.#modules;

    return earliest(
      ...instances.interrupted().values(),
      earliestTimer(sql, options.channel)
    );
  }

  /**
   * Whether the object's storage is to be destroyed now: the default
   * instance is done, and nothing an outbox still has to deliver is in the
   * way.
   */
  #destroyIsDue(): boolean {
    const { engine, instances, options } = this.#modules;

    if (options.destroyOnDone === undefined) {
      return false;
    }

    if (instances.load(defaultKey).snapshot?.status !== 'done') {
      return false;
    }

    return (
      options.destroyOnDone === 'discardDeliveries' || !engine.hasUndelivered()
    );
  }

  /** Ends everything in memory before the scheduler deletes the storage. */
  #stop(): Promise<void> {
    this.#stopped = true;
    this.#modules.instances.stop();
    this.#actors.stopAll();

    return Promise.resolve();
  }
}

traceMethods(DurabilityMachine.prototype, 'DurabilityMachine');
