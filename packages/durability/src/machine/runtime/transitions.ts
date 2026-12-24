import { isUnhandled, type EventObject, type InspectionEvent } from 'xstate';
import * as v from 'valibot';
import {
  MachineNotStartedError,
  MachineTransitionInProgressError,
  MachineUnsupportedError,
} from '../errors.ts';
import { reportFailure, serializeError } from '../../shared/errors.ts';
import type { Engine } from '../../scheduler/index.ts';
import type { Committer } from './commit.ts';
import type {
  ActorEvent,
  AfterCommitTask,
  LoadedInstance,
} from './concepts.ts';
import { publicKey, type Instances } from '../persistence/instances.ts';
import type { EmitEvent } from '../lifecycle.ts';
import type { MachineOptions } from '../options.ts';
import { isCurrentSender } from './sender.ts';
import type { TimerRow } from '../persistence/store.ts';

type Delivery =
  | ActorEvent
  | {
      kind: 'application' | 'interrupted';
      target: LoadedInstance;
      event: EventObject;
    }
  | {
      kind: 'timer';
      target: LoadedInstance;
      event: EventObject;
      row: TimerRow;
    };

const actorEventSchema = v.looseObject({ actorId: v.string() });

export class Transitions {
  readonly #engine: Engine;
  readonly #options: MachineOptions;
  readonly #instances: Instances;
  readonly #committer: Committer;
  readonly #emit: EmitEvent;
  #transitioning = false;
  #afterCommit: AfterCommitTask[] = [];

  constructor(
    engine: Engine,
    options: MachineOptions,
    instances: Instances,
    committer: Committer,
    emit: EmitEvent
  ) {
    this.#engine = engine;
    this.#options = options;
    this.#instances = instances;
    this.#committer = committer;
    this.#emit = emit;
  }

  get transitioning(): boolean {
    return this.#transitioning;
  }

  inspect(event: InspectionEvent): void {
    if (this.#transitioning) {
      this.#afterCommit.push({ kind: 'inspect', event });

      return;
    }

    if (this.#options.inspect !== null) {
      this.#options.inspect(event);
    }
  }

  deferActorEvent(delivery: ActorEvent): void {
    this.#afterCommit.push(delivery);
  }

  start(instance: LoadedInstance, input: unknown): void {
    this.#instances.sync(instance);

    if (instance.snapshot !== undefined) {
      return;
    }

    this.#inTransition(instance, () => {
      const execution = this.#instances.newExecution(instance, 0);
      const [next, effects] = execution.initialTransition(input);

      // The fresh start id keeps the idempotency keys of an instance started
      // under a key that was deleted apart from those of the earlier one.
      this.#committer.commitStep(
        instance,
        execution,
        {
          next,
          effects,
          event: undefined,
          firedTimer: undefined,
        },
        crypto.randomUUID()
      );
    });
  }

  apply(input: Delivery): boolean {
    const { target: instance } = input;
    this.#instances.sync(instance);

    const firedTimer = input.kind === 'timer' ? input.row : undefined;

    if (firedTimer !== undefined) {
      const deletedStartId = this.#instances.deletedStartDuringTimerPass(
        instance.key
      );

      if (deletedStartId !== undefined && instance.startId !== deletedStartId) {
        // A rolled_back listener during sync() can delete this key inside a
        // transaction that rolls back; re-sync before rejecting as stale.
        this.#instances.sync(instance);

        if (instance.startId !== deletedStartId) {
          return false;
        }
      }
    }

    const { execution, snapshot: previous } = instance;

    if (execution === undefined || previous === undefined) {
      if (input.kind === 'application') {
        throw new MachineNotStartedError(publicKey(instance.key));
      }

      return false;
    }

    if (
      firedTimer !== undefined &&
      firedTimer.source !== execution.rootAddress
    ) {
      throw new MachineUnsupportedError(
        `The timer ${firedTimer.timer} of machine "${this.#options.machine.id}" was set by the actor "${firedTimer.source}", which is not the machine`
      );
    }

    if (
      input.kind === 'actorEvent' &&
      (input.execution !== execution ||
        !isCurrentSender(
          input.source,
          execution.rootAddress,
          previous.children
        ))
    ) {
      return false;
    }

    return this.#inTransition(instance, () => {
      let { event } = input;
      let computed = execution.transition(previous, event);
      const [afterTimer, timerEffects] = computed;
      const delivery = timerEffects[0]?.effect;

      // XState consumes a delayed self-send before delivering it. Checkpointing
      // between those two steps would lose the event if its action failed.
      if (
        firedTimer !== undefined &&
        delivery?.kind === 'builtin' &&
        delivery.type === '@xstate.sendTo' &&
        delivery.target === delivery.source &&
        previous.timers.some(
          (timer) =>
            timer.type === '@xstate.sendTo' &&
            timer.occurrence === firedTimer.occurrence
        )
      ) {
        event = delivery.event;
        computed = execution.transition(afterTimer, event);
      }

      const [next, effects] = computed;

      if (next.status === 'error' && previous.status !== 'error') {
        this.#keepStateAfterError(instance, event, next.error);

        return false;
      }

      // XState also leaves the snapshot as it is when it rejects an event's
      // payload, which it reports as an effect.
      const accepted = !isUnhandled(previous, computed) && next !== previous;

      if (!accepted && input.kind === 'application') {
        this.#emit(instance.key, {
          type: 'event_refused',
          event: event.type,
          state: previous.value,
        });
      }

      if (accepted || effects.length > 0 || firedTimer !== undefined) {
        this.#committer.commitStep(instance, execution, {
          next,
          effects,
          event,
          firedTimer,
        });
      }

      return accepted;
    });
  }

  delete(instance: LoadedInstance): boolean {
    if (this.#transitioning) {
      throw new MachineTransitionInProgressError();
    }

    this.#instances.sync(instance);

    return this.#committer.commitDeletion(instance);
  }

  /**
   * XState ends a machine for good when it has no transition for a child
   * actor's error. An instance must not become inert because of a missing
   * handler, so the error is reported and the state kept. The actor has
   * ended all the same, which the stored snapshot is made to say.
   */
  #keepStateAfterError(
    instance: LoadedInstance,
    event: EventObject,
    error: unknown
  ): void {
    const actor = v.safeParse(actorEventSchema, event);

    reportFailure(
      'durability.machine.actor_error_unhandled',
      { machine: this.#options.machine.id, eventType: event.type },
      error
    );

    this.#committer.commitActorEnd(instance);
    this.#emit(instance.key, {
      type: 'actor_error_unhandled',
      actorId: actor.success ? actor.output.actorId : '',
      error: serializeError(error),
    });
  }

  /**
   * Runs one step in one transaction. XState calls the machine's transition
   * functions while it computes the step, so that happens inside the
   * transaction too: what they write rolls back with the step, and an event
   * they send to this helper is refused.
   */
  #inTransition<Result>(instance: LoadedInstance, run: () => Result): Result {
    if (this.#transitioning) {
      throw new MachineTransitionInProgressError();
    }

    let returned: Result;
    this.#transitioning = true;
    const tasks = this.#afterCommit;

    try {
      returned = this.#engine.transactionSync(run);
    } finally {
      this.#transitioning = false;
      this.#afterCommit = [];
    }

    // Also for a step that wrote nothing: what was inspected then reaches
    // the application after the steps before it, and not at all if the
    // snapshot it was computed from is rolled back.
    if (tasks.length > 0) {
      this.#instances.deferUntilConfirmed(instance, tasks);
    }

    return returned;
  }
}
