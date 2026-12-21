import {
  stopActor,
  type AnyActor,
  type AnyMachineSnapshot,
  type StartExecutableEffect,
} from 'xstate';
import type { DurableEffect } from 'xstate/durable';
import { reportFailure } from '../../shared/errors.js';
import type {
  ActorEffect,
  LoadedInstance,
  MachineModules,
} from './concepts.js';
import { interruptedEvent } from './events.js';
import { keysWithDueTimers } from '../persistence/store.js';
import { failedDeliveryRetryMs } from './timers.js';

const childActors = (
  snapshot: AnyMachineSnapshot | undefined
): Array<[actorId: string, actor: AnyActor]> => {
  // SAFETY: a machine snapshot's `children` are its child actors by id,
  // with `undefined` where one was removed; XState types them loosely.
  const children = (snapshot?.children ?? {}) as Record<
    string,
    AnyActor | undefined
  >;

  return Object.entries(children).flatMap(([actorId, actor]) =>
    actor === undefined ? [] : [[actorId, actor]]
  );
};

export class ActorRunner {
  readonly #modules: MachineModules;
  readonly #started = new WeakSet<object>();
  #resolveNoActorsRunning: (() => void) | null = null;
  #noActorsRunning: Promise<void> | null = null;

  constructor(modules: MachineModules) {
    this.#modules = modules;
  }

  carryOutConfirmedEffect(
    instance: LoadedInstance,
    { effect, ...identity }: ActorEffect
  ): void {
    try {
      if (effect.type === '@xstate.start') {
        this.#start(instance, { ...identity, effect }, false);

        return;
      }

      const stopsRunningActor =
        effect.type === '@xstate.stop' && this.#isRunning(effect.actor);

      effect.exec();

      if (stopsRunningActor) {
        this.#modules.emit(instance.key, {
          type: 'actor_stopped',
          actorId: effect.id,
        });
      }
    } catch (error) {
      reportFailure(
        'durability.machine.actor_effect_failed',
        { machine: this.#modules.options.machine.id, effect: effect.type },
        error
      );
    }
  }

  restartInterrupted(now: number): void {
    const { engine, instances, options } = this.#modules;
    const interrupted = instances.interrupted();

    if (interrupted.size === 0) {
      return;
    }

    // A bounded timer pass may have left an actor's deadline for the next pass.
    const due = keysWithDueTimers(engine.sql, options.channel, now);

    for (const [key, restartAt] of [...interrupted]) {
      if (restartAt > now || due.has(key)) {
        continue;
      }

      const instance = instances.loadForRecovery(key, 'alarm');

      if (!instance) {
        continue;
      }

      const restarts = instance.pendingActorRestarts;

      // Cleared first: a rollback found while an actor is announced reads
      // the instance again, which marks it once more.
      instances.clearInterrupted(key);
      instance.pendingActorRestarts = [];

      for (const effect of restarts) {
        this.#restart(instance, effect);
      }
    }
  }

  stopActors(key: string, snapshot: AnyMachineSnapshot): void {
    for (const [actorId, actor] of childActors(snapshot)) {
      if (!this.#isRunning(actor)) {
        continue;
      }

      stopActor(actor);
      this.#modules.emit(key, { type: 'actor_stopped', actorId });
    }
  }

  stopAll(): void {
    for (const instance of this.#modules.instances.loaded()) {
      if (instance.snapshot !== undefined) {
        this.stopActors(instance.key, instance.snapshot);
      }
    }

    this.resolveIfNoActorsAreRunning();
  }

  whenNoActorsAreRunning(): Promise<void> {
    if (!this.#running()) {
      return Promise.resolve();
    }

    this.#noActorsRunning ??= new Promise((resolve) => {
      this.#resolveNoActorsRunning = resolve;
    });

    return this.#noActorsRunning;
  }

  resolveIfNoActorsAreRunning(): void {
    if (this.#running()) {
      return;
    }

    if (this.#resolveNoActorsRunning !== null) {
      this.#resolveNoActorsRunning();
    }

    this.#resolveNoActorsRunning = null;
    this.#noActorsRunning = null;
  }

  #running(): boolean {
    for (const instance of this.#modules.instances.loaded()) {
      for (const [, actor] of childActors(instance.snapshot)) {
        if (this.#isRunning(actor)) {
          return true;
        }
      }
    }

    return false;
  }

  #isRunning(actor: AnyActor): boolean {
    return this.#started.has(actor) && actor.getSnapshot().status === 'active';
  }

  #start(
    instance: LoadedInstance,
    { id, effect }: DurableEffect<StartExecutableEffect>,
    restarted: boolean
  ): void {
    // A later step of the same turn may have left the actor's state already.
    if (instance.snapshot?.children[effect.id] !== effect.actor) {
      return;
    }

    this.#started.add(effect.actor);
    this.#modules.emit(instance.key, {
      type: 'actor_started',
      actorId: effect.id,
      effectId: id,
      restarted,
    });
    effect.exec();
  }

  #restart(
    instance: LoadedInstance,
    restart: DurableEffect<StartExecutableEffect>
  ): void {
    const { transitions, emit, options } = this.#modules;
    const { effect } = restart;

    if (instance.snapshot?.children[effect.id] !== effect.actor) {
      return;
    }

    emit(instance.key, { type: 'actor_interrupted', actorId: effect.id });

    try {
      transitions.apply({
        kind: 'interrupted',
        target: instance,
        event: interruptedEvent(effect.id),
      });
    } catch (error) {
      reportFailure(
        'durability.machine.actor_restart_failed',
        { machine: options.machine.id, actor: effect.id },
        error
      );

      this.#modules.instances.retryActorRestart(
        instance,
        restart,
        Date.now() + failedDeliveryRetryMs
      );

      return;
    }

    this.#start(instance, restart, true);
  }
}
