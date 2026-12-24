import type {
  AnyStateMachine,
  EventFromLogic,
  InputFrom,
  InspectionEvent,
  SnapshotFrom,
  StateValue,
} from 'xstate';
import type { SerializedError } from '../shared/errors.ts';
import type { SchedulerAttachment } from '../scheduler/index.ts';

export type MachineChange<TMachine extends AnyStateMachine> = {
  key: string | undefined;
  snapshot: SnapshotFrom<TMachine>;
  /** `undefined` for the change `start()` made. */
  previous: SnapshotFrom<TMachine> | undefined;
  /** The type of the event that caused it; `undefined` for `start()`. */
  event: string | undefined;
};

export type MachineSendResult<TMachine extends AnyStateMachine> = {
  accepted: boolean;
  snapshot: SnapshotFrom<TMachine>;
};

/**
 * The event the helper sends a machine before it starts a child actor again
 * that an eviction cut off. A machine that has no transition for it keeps
 * its state, and the actor is started again from the beginning.
 */
export type MachineInterruptedEvent = {
  type: 'durability.interrupted';
  actorId: string;
};

export type MachineEventBase = {
  entityKind: 'machine';
  /** The instance key; absent for the default instance. */
  key?: string;
  timestamp: number;
};

export type MachineEventDetail =
  | { type: 'started'; state: StateValue }
  | { type: 'transition'; event: string; from: StateValue; to: StateValue }
  | { type: 'event_refused'; event: string; state: StateValue }
  | { type: 'done' }
  | { type: 'deleted' }
  | { type: 'rolled_back' }
  /** `timer` is XState's key of the timer, as JSON. */
  | { type: 'timer_scheduled'; timer: string; dueAt: number }
  | { type: 'timer_cancelled'; timer: string }
  /** `accepted` is false for a timer XState no longer held as pending. */
  | { type: 'timer_fired'; timer: string; accepted: boolean }
  /**
   * `effectId` is XState's id of the effect that started the actor:
   * `<transition index>:<effect index>`, or `restore:…` for a restart.
   */
  | {
      type: 'actor_started';
      actorId: string;
      effectId: string;
      restarted: boolean;
    }
  | { type: 'actor_interrupted'; actorId: string }
  | { type: 'actor_stopped'; actorId: string }
  /** The machine had no transition for the actor's error; its state is kept. */
  | { type: 'actor_error_unhandled'; actorId: string; error: SerializedError };

/** Best-effort lifecycle signal of a durable machine. */
export type DurabilityMachineEvent = MachineEventBase & MachineEventDetail;

export type DurabilityMachineConfig<TMachine extends AnyStateMachine> =
  SchedulerAttachment & {
    /**
     * Stable channel ID. Helpers on one scheduler share storage, partitioned
     * by channel; each has its own machine and instances. Defaults to
     * `default`.
     */
    channel?: string;
    /**
     * The XState machine. Its transition functions and actions must be
     * synchronous, and the actors it invokes or spawns must be made with
     * `createAsyncLogic` or `createCallbackLogic`.
     */
    machine: TMachine;
    /**
     * Destroys the Durable Object's storage once the default instance is
     * done: `afterDeliveries` first lets every outbox on the same scheduler
     * deliver what it holds, `discardDeliveries` deletes that with the rest.
     */
    destroyOnDone?: 'afterDeliveries' | 'discardDeliveries';
    inspect?: (event: InspectionEvent) => void;
    onLifecycleEvent?: (event: DurabilityMachineEvent) => void | Promise<void>;
  };

export type MachineInstance<TMachine extends AnyStateMachine> = {
  /** The instance key, or `undefined` for the default instance. */
  readonly key: string | undefined;
  readonly snapshot: SnapshotFrom<TMachine> | undefined;
  start(
    ...input: undefined extends InputFrom<TMachine>
      ? [input?: InputFrom<TMachine>]
      : [input: InputFrom<TMachine>]
  ): SnapshotFrom<TMachine>;
  send(event: EventFromLogic<TMachine>): MachineSendResult<TMachine>;
  /** Deletes the snapshot and stops its child actors. True when it was started. */
  delete(): boolean;
};
