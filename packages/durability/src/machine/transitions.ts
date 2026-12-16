import { isUnhandled, type EventObject, type InspectionEvent } from 'xstate';
import * as v from 'valibot';
import {
  MachineNotStartedError,
  MachineTransitionInProgressError,
  reportFailure,
  serializeError,
} from '../errors.js';
import type { Engine } from '../scheduler/index.js';
import type { Committer } from './commit.js';
import type { LoadedInstance } from './concepts.js';
import { publicKey, type Instances } from './instances.js';
import type { EmitEvent } from './lifecycle.js';
import type { MachineOptions } from './options.js';
import type { TimerRow } from './store.js';

/**
 * Who brought an event: the application, through `send()`, or the helper
 * itself, for a timer that is due or for what a child actor sent.
 */
export type EventOrigin = 'application' | 'helper';

const actorEventSchema = v.looseObject({ actorId: v.string() });

/**
 * Takes an instance from one snapshot to the next: XState computes the step
 * and one synchronous commit writes it.
 */
export class Transitions {
  readonly #engine: Engine;
  readonly #options: MachineOptions;
  readonly #instances: Instances;
  readonly #committer: Committer;
  readonly #emit: EmitEvent;
  #transitioning = false;
  /** What XState reported to the application's inspector during the transition in progress. */
  #inspected: InspectionEvent[] = [];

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

  /** Whether a transition of this helper is being computed or committed. */
  get transitioning(): boolean {
    return this.#transitioning;
  }

  /**
   * Takes what XState reports to the application's inspector. What it
   * reports while a transition is computed waits until the transition's
   * commit is confirmed, and is dropped if the commit does not stand.
   */
  inspect(event: InspectionEvent): void {
    if (this.#transitioning) {
      this.#inspected.push(event);

      return;
    }

    this.#options.inspect?.(event);
  }

  /** Enters the machine's initial state if the instance has no stored snapshot. */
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

  /**
   * Applies an event to an instance: XState computes the step from the
   * stored snapshot and one commit writes it, together with the deletion of
   * the timer row whose firing the event is. True when the machine had a
   * transition for the event. The application's events need a started
   * instance; the helper's own are dropped without one.
   */
  apply(
    instance: LoadedInstance,
    event: EventObject,
    origin: EventOrigin,
    firedTimer?: TimerRow
  ): boolean {
    this.#instances.sync(instance);

    const { execution, snapshot: previous } = instance;

    if (execution === undefined || previous === undefined) {
      if (origin === 'application') {
        throw new MachineNotStartedError(publicKey(instance.key));
      }

      return false;
    }

    return this.#inTransition(instance, () => {
      const computed = execution.transition(previous, event);
      const [next, effects] = computed;

      if (next.status === 'error' && previous.status !== 'error') {
        this.#keepStateAfterError(instance, event, next.error);

        return false;
      }

      // XState also leaves the snapshot as it is when it rejects an event's
      // payload, which it reports as an effect.
      const accepted = !isUnhandled(previous, computed) && next !== previous;

      if (!accepted && origin === 'application') {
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

  /** Deletes an instance's snapshot. True when it was started. */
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
    this.#inspected = [];

    try {
      returned = this.#engine.transactionSync(run);
    } finally {
      this.#transitioning = false;
    }

    const inspected = this.#inspected;
    this.#inspected = [];

    // Also for a step that wrote nothing: what was inspected then reaches
    // the application after the steps before it, and not at all if the
    // snapshot it was computed from is rolled back.
    if (inspected.length > 0) {
      this.#instances.deferUntilConfirmed(
        instance,
        inspected.map((event) => ({ kind: 'inspect', event }))
      );
    }

    return returned;
  }
}
