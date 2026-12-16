/**
 * The helper's own vocabulary: the things its modules pass to each other,
 * each defined once.
 */
import type {
  AnyMachineSnapshot,
  AnyStateMachine,
  EventObject,
  ExecutableEffect,
  InspectionEvent,
  SendToExecutableEffect,
  StartExecutableEffect,
  StopExecutableEffect,
} from 'xstate';
import type { DurableEffect, DurableExecution } from 'xstate/durable';
import type { Engine } from '../scheduler/index.js';
import type { Committer } from './commit.js';
import type { Instances } from './instances.js';
import type { EmitEvent } from './lifecycle.js';
import type { MachineOptions } from './options.js';
import type { TimerRow } from './store.js';
import type { Transitions } from './transitions.js';
import type { MachineEventDetail } from './types.js';

/**
 * XState's execution of one instance: it computes the instance's
 * transitions and owns its child actors. A restored instance gets a new one.
 */
export type MachineExecution = DurableExecution<AnyStateMachine>;

/**
 * An effect: something XState leaves to its host when it computes a step,
 * with XState's id for it, `<transition index>:<effect index>`.
 */
export type MachineEffect = DurableEffect<ExecutableEffect>;

/**
 * A loaded instance: one instance of the machine as this object instance
 * holds it in memory, read from its stored row the first time it is used.
 */
export type LoadedInstance = {
  /** The storage key: the empty string for the default instance. */
  key: string;
  /** `undefined` until `start()`, and again after `delete()`. */
  execution: MachineExecution | undefined;
  /** `undefined` until `start()`, and again after `delete()`. */
  snapshot: AnyMachineSnapshot | undefined;
  /** The stored row's revision; 0 when there is no row. */
  revision: number;
  /**
   * The stored row's start id, fresh for each `start()` that created a row,
   * and part of every idempotency key of the instance; empty when there is
   * no row.
   */
  startId: string;
  /**
   * The revision of the row this object instance last deleted; 0 when it
   * deleted none. A row started afterwards continues from it: if the deletion
   * rolls back, the deleted row is the stored one again, and no revision of
   * the new row may be mistaken for one of its.
   */
  deletedRevision: number;
  /**
   * The effects that start the child actors of a snapshot read from storage,
   * which no object instance is running. They are run on the next wake.
   */
  restart: Array<DurableEffect<StartExecutableEffect>>;
  unconfirmed: UnconfirmedCommit[];
};

/**
 * A step: what XState computed for one event, or for `start()`, with
 * nothing written yet.
 */
export type Step = {
  /** The same snapshot as before when the machine had no transition for the event. */
  next: AnyMachineSnapshot;
  effects: MachineEffect[];
  /** `undefined` for `start()`. */
  event: EventObject | undefined;
  /** The timer whose firing is the event, if it is one. Its row goes with the step. */
  firedTimer: TimerRow | undefined;
};

/**
 * An effect on a child actor. It is carried out in memory, so only once the
 * commit of its step is confirmed.
 */
export type ActorEffect = DurableEffect<
  StartExecutableEffect | StopExecutableEffect | SendToExecutableEffect
>;

/**
 * An after-commit task: something a commit leaves to do in memory. It is
 * carried out only once the commit is confirmed.
 */
export type AfterCommitTask =
  | { kind: 'emit'; event: MachineEventDetail }
  | {
      kind: 'notifySubscribers';
      previous: AnyMachineSnapshot | undefined;
      next: AnyMachineSnapshot;
      /** The type of the event that caused the change; `undefined` for `start()`. */
      event: string | undefined;
    }
  | { kind: 'actorEffect'; effect: ActorEffect }
  /** Stops the child actors of a snapshot that was deleted. */
  | { kind: 'stopActors'; snapshot: AnyMachineSnapshot }
  /** Hands the application's inspector what XState reported during the step. */
  | { kind: 'inspect'; event: InspectionEvent };

/**
 * An unconfirmed commit: one that returned, but that a transaction of the
 * caller around it can still roll back. It is confirmed when a later read
 * finds the revision it wrote still stored.
 */
export type UnconfirmedCommit = {
  /** The revision the instance's row had when the commit returned. */
  revision: number;
  tasks: AfterCommitTask[];
  /**
   * The deletion sequence number the commit wrote, for a deletion that the
   * revision cannot confirm: that of an instance created in the same turn.
   */
  deletionSequence?: number;
  /** Set once the deletion sequence shows that the commit was rolled back. */
  rolledBack?: boolean;
};

/** The modules of one helper, as handed to those that deliver events to it. */
export type MachineModules = {
  engine: Engine;
  options: MachineOptions;
  instances: Instances;
  committer: Committer;
  transitions: Transitions;
  emit: EmitEvent;
};
