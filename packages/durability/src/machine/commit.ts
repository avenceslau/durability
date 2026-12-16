import type {
  AnyMachineSnapshot,
  CustomExecutableEffect,
  SpawnExecutableEffect,
  TimerKey,
} from 'xstate';
import {
  MachineActionError,
  MachineSnapshotError,
  MachineUnsupportedError,
} from '../errors.js';
import { isObject, isThenable } from '../predicates.js';
import type {
  AfterCommitTask,
  LoadedInstance,
  MachineEffect,
  MachineExecution,
  Step,
} from './concepts.js';
import { defaultKey, type Instances } from './instances.js';
import type { MachineOptions } from './options.js';
import { encodeSnapshot } from './snapshot.js';
import {
  deleteFiredTimer,
  deleteMachine,
  deleteTimer,
  writeMachine,
  writeTimer,
} from './store.js';
import type { MachineEventDetail } from './types.js';

/** The kinds of actor logic that run in memory for as long as their state is active. */
const liveWorkKinds = ['async', 'callback'];

/**
 * Refuses a child actor the helper cannot run. Logic made with
 * `createAsyncLogic` or `createCallbackLogic` names itself in its snapshot;
 * a child machine, an observable or step logic keeps state of its own that
 * no commit would hold.
 */
const assertRunsInMemory = (effect: SpawnExecutableEffect): void => {
  const snapshot: unknown = effect.actor.getSnapshot();

  const kinds =
    isObject(snapshot) && 'effects' in snapshot ? snapshot.effects : undefined;

  if (isObject(kinds) && liveWorkKinds.some((kind) => kind in kinds)) {
    return;
  }

  throw new MachineUnsupportedError(
    `The actor "${effect.id}" is not made with createAsyncLogic or createCallbackLogic, the only kinds a durable machine runs`
  );
};

/** XState's key of a timer without the occurrence, as the timer's row holds it. */
export const timerName = ({ occurrence: _, ...key }: TimerKey): string =>
  JSON.stringify(key);

const emitTask = (event: MachineEventDetail): AfterCommitTask => ({
  kind: 'emit',
  event,
});

/** The tasks that tell observers about a new snapshot; none when it did not change. */
const announcement = (
  previous: AnyMachineSnapshot | undefined,
  { next, event }: Step
): AfterCommitTask[] => {
  if (next === previous) {
    return [];
  }

  const tasks: AfterCommitTask[] = [
    emitTask(
      previous === undefined || event === undefined
        ? { type: 'started', state: next.value }
        : {
            type: 'transition',
            event: event.type,
            from: previous.value,
            to: next.value,
          }
    ),
    {
      kind: 'notifySubscribers',
      previous,
      next,
      event: event?.type,
    },
  ];

  if (next.status === 'done' && previous?.status !== 'done') {
    tasks.push(emitTask({ type: 'done' }));
  }

  return tasks;
};

/** The commit in progress: where its rows go and what it leaves for afterwards. */
type OpenCommit = {
  sql: SqlStorage;
  instance: LoadedInstance;
  afterCommit: AfterCommitTask[];
  /** The start id of the instance's row, which a start writes first. */
  startId: string;
  /** XState's id of the action that is running, if one is. */
  runningAction: string | undefined;
};

/**
 * Writes the commits that change an instance: one step, or its deletion.
 * While a step's effects are carried out it is also where XState's requests
 * to its host arrive: a timer to schedule or to cancel.
 */
export class Committer {
  readonly #instances: Instances;
  readonly #options: MachineOptions;
  #open: OpenCommit | undefined;

  constructor(instances: Instances, options: MachineOptions) {
    this.#instances = instances;
    this.#options = options;
  }

  /**
   * Writes one step in one synchronous commit: the row of the timer that
   * fired is deleted, the step's effects are carried out, and the snapshot
   * XState then persists, child actors included, is written as the row's
   * next revision. A start passes the fresh `startId` of the row it creates.
   */
  commitStep(
    instance: LoadedInstance,
    execution: MachineExecution,
    step: Step,
    startId = instance.startId
  ): void {
    const instances = this.#instances;
    const { next, effects, firedTimer } = step;
    const previous = instance.snapshot;

    const afterCommit = instances.commit(instance, (sql) => {
      const commit: OpenCommit = {
        sql,
        instance,
        afterCommit: [],
        startId,
        runningAction: undefined,
      };

      if (firedTimer !== undefined) {
        deleteFiredTimer(sql, this.#options.channel, firedTimer);
      }

      this.#open = commit;

      try {
        for (const effect of effects) {
          this.#carryOutEffect(commit, effect);
        }
      } finally {
        this.#open = undefined;
      }

      if (next !== previous) {
        this.#writeSnapshotRow(sql, instance, execution, next, startId);
      }

      return commit.afterCommit;
    });

    instances.deferUntilConfirmed(instance, [
      ...announcement(previous, step),
      ...afterCommit,
    ]);
  }

  /**
   * Writes the row again for a snapshot that did not change, after one of
   * its child actors ended without the machine taking a transition: the
   * stored snapshot must not call for that actor any more.
   */
  commitActorEnd(instance: LoadedInstance): void {
    const { execution, snapshot } = instance;

    if (execution === undefined || snapshot === undefined) {
      return;
    }

    this.#instances.commit(instance, (sql) => {
      this.#writeSnapshotRow(
        sql,
        instance,
        execution,
        snapshot,
        instance.startId
      );
    });
  }

  /** Deletes an instance's snapshot and timers in one commit. True when it had been started. */
  commitDeletion(instance: LoadedInstance): boolean {
    const instances = this.#instances;
    const deleted = instance.snapshot;

    // Memory holds the stored instance, so there is no row to delete.
    if (deleted === undefined) {
      return false;
    }

    // The instance may have been created by a commit of this turn, which a
    // rollback can undo together with the deletion.
    const needsSequence = instance.unconfirmed.length > 0;

    const deletionSequence = instances.commit(instance, (sql) => {
      deleteMachine(sql, this.#options.channel, instance.key);

      const sequence = needsSequence
        ? instances.nextDeletionSequence(sql)
        : undefined;

      instance.deletedRevision = Math.max(
        instance.deletedRevision,
        instance.revision
      );
      instance.execution = undefined;
      instance.snapshot = undefined;
      instance.revision = 0;
      instance.startId = '';
      instance.restart = [];
      instances.setLiveWork(instance, false);

      return sequence;
    });

    instances.deferUntilConfirmed(
      instance,
      [
        { kind: 'stopActors', snapshot: deleted },
        emitTask({ type: 'deleted' }),
      ],
      deletionSequence
    );

    return true;
  }

  /**
   * Writes the row of a timer XState schedules while a step's effects are
   * carried out. The row's due time is the record of the deadline. Only a
   * step's effects schedule timers, so outside a commit there is none to
   * write.
   */
  scheduleTimer(source: string, timer: TimerKey, delayMs: number): void {
    const commit = this.#open;

    if (commit === undefined) {
      return;
    }

    const name = timerName(timer);
    const dueAt = Date.now() + Math.round(delayMs);

    writeTimer(commit.sql, {
      channel: this.#options.channel,
      machine: commit.instance.key,
      source,
      timer: name,
      occurrence: timer.occurrence,
      dueAt,
    });

    commit.afterCommit.push(
      emitTask({ type: 'timer_scheduled', timer: name, dueAt })
    );
  }

  /** Deletes the row of a timer XState cancels while a step's effects are carried out. */
  cancelTimer(source: string, timer: TimerKey): void {
    const commit = this.#open;

    if (commit === undefined) {
      return;
    }

    const name = timerName(timer);

    const cancelled = deleteTimer(commit.sql, {
      channel: this.#options.channel,
      machine: commit.instance.key,
      source,
      timer: name,
    });

    // The timer that fired is cancelled too when its state is left, and its
    // row went with the firing.
    if (cancelled) {
      commit.afterCommit.push(
        emitTask({ type: 'timer_cancelled', timer: name })
      );
    }
  }

  /**
   * The idempotency key of the action that is running: the instance's
   * address, the start id of its row and XState's id of the action's
   * effect. No two actions of an instance share one, also across a deletion
   * and a new start under the same key, and an action never runs twice.
   */
  idempotencyKey(): string {
    const commit = this.#open;

    if (commit?.runningAction === undefined) {
      throw new TypeError(
        'An idempotency key belongs to an action of the machine, and none is running'
      );
    }

    const { machine } = this.#options;
    const { key } = commit.instance;
    const address = key === defaultKey ? machine.id : `${machine.id}/${key}`;

    return `${address}:${commit.startId}:${commit.runningAction}`;
  }

  /**
   * Carries out one effect of a step inside its commit, or leaves it as a
   * task for after the commit when it acts on a child actor in memory.
   */
  #carryOutEffect(commit: OpenCommit, { effect, ...identity }: MachineEffect) {
    if (effect.kind === 'emit') {
      throw new MachineUnsupportedError(
        `The machine emitted "${effect.type}", which a durable machine has no listener for; use subscribe() or stage a message in an outbox`
      );
    }

    if (effect.kind === 'action') {
      commit.runningAction = identity.id;

      try {
        this.#runAction(effect);
      } finally {
        commit.runningAction = undefined;
      }

      return;
    }

    switch (effect.type) {
      case '@xstate.start':
      case '@xstate.stop': {
        commit.afterCommit.push({
          kind: 'actorEffect',
          effect: { ...identity, effect },
        });

        return;
      }

      case '@xstate.sendTo': {
        // A delayed send is a timer, which XState schedules when this runs.
        if (effect.delay === undefined) {
          commit.afterCommit.push({
            kind: 'actorEffect',
            effect: { ...identity, effect },
          });
        } else {
          effect.exec();
        }

        return;
      }

      case '@xstate.spawn': {
        assertRunsInMemory(effect);
        effect.exec();

        return;
      }

      // What is left schedules or cancels a timer, or tells XState's own
      // runtime something.
      default: {
        effect.exec();
      }
    }
  }

  /**
   * Runs one of the machine's own actions. It runs inside the commit, so what
   * it writes, such as a message it stages in an outbox, is committed with the
   * transition or not at all. That is also why it cannot be asynchronous.
   */
  #runAction(effect: CustomExecutableEffect): void {
    const returned: unknown = effect.exec();

    if (isThenable(returned)) {
      // The caller receives the synchronous error below, not the action's promise.
      void Promise.resolve(returned).catch(() => undefined);

      const action =
        effect.type === '' ? 'An inline action' : `The action "${effect.type}"`;

      throw new MachineActionError(
        `${action} returned a promise; an action runs inside the transition's commit and must be synchronous`
      );
    }
  }

  /** Writes a snapshot as the next revision of the instance's row. */
  #writeSnapshotRow(
    sql: SqlStorage,
    instance: LoadedInstance,
    execution: MachineExecution,
    snapshot: AnyMachineSnapshot,
    startId: string
  ): void {
    const { channel, machine } = this.#options;
    const checkpoint = execution.checkpoint(snapshot);
    const stored = encodeSnapshot(checkpoint.snapshot);

    const nextRevision =
      Math.max(instance.revision, instance.deletedRevision) + 1;

    const written = writeMachine(sql, {
      channel,
      key: instance.key,
      revision: instance.revision,
      nextRevision,
      startId,
      transitionIndex: checkpoint.nextTransitionIndex,
      snapshot: stored.json,
      hasLiveWork: stored.hasLiveWork,
    });

    // Every transition starts from the stored revision, so only a write to
    // the row from outside the helper, during the step, gets here.
    if (!written) {
      throw new MachineSnapshotError(
        `The stored snapshot of machine "${machine.id}" changed outside this helper`
      );
    }

    // The engine reads the pending work before the commit returns.
    instance.execution = execution;
    instance.snapshot = snapshot;
    instance.revision = nextRevision;
    instance.startId = startId;
    this.#instances.setLiveWork(instance, stored.hasLiveWork);
  }
}
