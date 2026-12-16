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

export type MachineExecution = DurableExecution<AnyStateMachine>;

/**
 * An effect: something XState leaves to its host when it computes a step,
 * with XState's id for it, `<transition index>:<effect index>`.
 */
export type MachineEffect = DurableEffect<ExecutableEffect>;

export type LoadedInstance = {
  /** The storage key: the empty string for the default instance. */
  key: string;
  execution: MachineExecution | undefined;
  snapshot: AnyMachineSnapshot | undefined;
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
  pendingActorRestarts: Array<DurableEffect<StartExecutableEffect>>;
  unconfirmed: UnconfirmedCommit[];
};

export type Step = {
  next: AnyMachineSnapshot;
  effects: MachineEffect[];
  event: EventObject | undefined;
  firedTimer: TimerRow | undefined;
};

export type ActorEffect = DurableEffect<
  StartExecutableEffect | StopExecutableEffect | SendToExecutableEffect
>;

export type AfterCommitTask =
  | { kind: 'emit'; event: MachineEventDetail }
  | {
      kind: 'notifySubscribers';
      previous: AnyMachineSnapshot | undefined;
      next: AnyMachineSnapshot;
      eventType: string | undefined;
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

export type MachineModules = {
  engine: Engine;
  options: MachineOptions;
  instances: Instances;
  committer: Committer;
  transitions: Transitions;
  emit: EmitEvent;
};
