import type {
  AnyStateMachine,
  EventFromLogic,
  EventObject,
  InputFrom,
  SnapshotFrom,
} from 'xstate';
import * as v from 'valibot';
import { traceLifecycle, traceMethods } from '../shared/dev.js';
import { MachineNotStartedError } from './errors.js';
import { reportFailure } from '../shared/errors.js';
import {
  migrateCapability,
  type DurabilityMigrationResult,
} from '../shared/migrations.js';
import { isFunction, isNonEmptyString } from '../shared/predicates.js';
import { engineFor } from '../scheduler/index.js';
import type { DurableTable } from '../shared/storage.js';
import { ActorRunner } from './runtime/actors.js';
import { Committer } from './runtime/commit.js';
import type {
  ActorEvent,
  AfterCommitTask,
  LoadedInstance,
  MachineModules,
} from './runtime/concepts.js';
import { eventSchema, reservedEventPrefixes } from './runtime/events.js';
import {
  alreadyDue,
  defaultKey,
  Instances,
  publicKey,
} from './persistence/instances.js';
import { lifecycleEmitter } from './lifecycle.js';
import { durabilityMachineMigrations } from './persistence/migrations.js';
import { parseOptions } from './options.js';
import { earliestTimer, machineKeys } from './persistence/store.js';
import { failedDeliveryRetryMs, fireDueTimers } from './runtime/timers.js';
import { Transitions } from './runtime/transitions.js';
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
} from './errors.js';

export { durabilityMachineMigrations } from './persistence/migrations.js';

const machinesTable: DurableTable = { name: 'durability_machines', key: 'key' };

const earliest = (...times: Array<number | null>): number | null => {
  const known = times.filter((time) => time !== null);

  return known.length === 0 ? null : Math.min(...known);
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
        engine.emitter<DurabilityMachineEvent>(config.onLifecycleEvent ?? null)
      )
    );

    engine.migrateSchema('machine', durabilityMachineMigrations);

    const instances = new Instances(engine, options, {
      performTask: (instance, task) => this.#performTask(instance, task),
      deliverActorEvent: (delivery) => this.#deliverActorEvent(delivery),
      scheduleTimer: (source, timer, delayMs) =>
        committer.scheduleTimer(source, timer, delayMs),
      cancelTimer: (source, timer) => committer.cancelTimer(source, timer),
      inspect:
        options.inspect === null ? null : (event) => transitions.inspect(event),
      afterCommitsChecked: () => this.#actors.resolveIfNoActorsAreRunning(),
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

  alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
    return this.#modules.engine.alarm(alarmInfo);
  }

  get snapshot(): SnapshotFrom<TMachine> | undefined {
    return this.#snapshotOf(defaultKey) ?? undefined;
  }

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

    Object.defineProperty(instance, 'snapshot', {
      get: () => this.#snapshotOf(key) ?? undefined,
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

  subscribe(listener: (change: MachineChange<TMachine>) => void): () => void {
    if (!isFunction(listener)) {
      throw new TypeError('listener must be a function');
    }

    this.#subscribers.add(listener);

    return () => {
      this.#subscribers.delete(listener);
    };
  }

  #snapshotOf(key: string): SnapshotFrom<TMachine> | null {
    // SAFETY: every snapshot of an instance comes from the machine the
    // helper was constructed with, which is TMachine.
    return (
      (this.#modules.instances.load(key).snapshot as
        | SnapshotFrom<TMachine>
        | undefined) ?? null
    );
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

    const accepted = this.#modules.transitions.apply({
      kind: 'application',
      target: instance,
      event: parsed,
    });

    return { accepted, snapshot: this.#started(instance) };
  }

  #deliverActorEvent(delivery: ActorEvent): void {
    const { target: instance, event } = delivery;
    const { engine, transitions, instances, options } = this.#modules;

    if (transitions.transitioning) {
      transitions.deferActorEvent(delivery);

      return;
    }

    try {
      transitions.apply(delivery);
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

    this.#actors.resolveIfNoActorsAreRunning();
  }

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
          event: task.eventType,
        } as MachineChange<TMachine>);

        return;
      }

      case 'actorEvent': {
        this.#deliverActorEvent(task);

        return;
      }

      case 'actorEffect': {
        this.#actors.carryOutConfirmedEffect(instance, task.effect);

        return;
      }

      case 'inspect': {
        if (this.#modules.options.inspect !== null) {
          this.#modules.options.inspect(task.event);
        }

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

    if (this.#destroyIsDue('alarm')) {
      await this.#modules.engine.destroy();

      return;
    }

    fireDueTimers(this.#modules, now);
    this.#modules.instances.scanLiveWork();
    this.#actors.restartInterrupted(now);

    // The scheduler sets its in-memory timer again when this returns, which
    // can be long after: until then the machine's next timer needs it set.
    this.#modules.engine.refreshEarlyAlarm();

    await this.#actors.whenNoActorsAreRunning();
  }

  /**
   * When the object must next be awake for the machine, which is what the
   * alarm is set for. A stored child actor needs an alarm close by for as
   * long as it is stored: inside an alarm invocation the platform's
   * redelivery covers it, and outside one this is the alarm that adopts it.
   */
  #nextPendingAt(sql: SqlStorage): number | null {
    if (this.#stopped) {
      return null;
    }

    const { instances, options } = this.#modules;

    if (this.#destroyIsDue() || instances.keysWithLiveWork().size > 0) {
      return alreadyDue;
    }

    return earliestTimer(sql, options.channel) ?? null;
  }

  #nextTimerAt(sql: SqlStorage): number | null {
    if (this.#destroyIsDue()) {
      return alreadyDue;
    }

    const { instances, options } = this.#modules;

    return earliest(
      ...instances.interrupted().values(),
      earliestTimer(sql, options.channel) ?? null
    );
  }

  #destroyIsDue(phase: 'schedule' | 'alarm' = 'schedule'): boolean {
    const { engine, instances, options } = this.#modules;

    if (options.destroyOnDone === null) {
      return false;
    }

    const instance = instances.loadForRecovery(defaultKey, phase);

    if (instance?.snapshot?.status !== 'done') {
      return false;
    }

    return (
      options.destroyOnDone === 'discardDeliveries' || !engine.hasUndelivered()
    );
  }

  #stop(): Promise<void> {
    this.#stopped = true;
    this.#modules.instances.stop();
    this.#actors.stopAll();

    return Promise.resolve();
  }
}

traceMethods(DurabilityMachine.prototype, 'DurabilityMachine');
