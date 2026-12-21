import type { InspectionEvent, TimerKey } from 'xstate';
import {
  DurabilityDestroyedError,
  MachineSnapshotError,
  reportFailure,
} from '../../errors.js';
import type { Engine } from '../../scheduler/index.js';
import type {
  ActorEvent,
  AfterCommitTask,
  LoadedInstance,
  MachineExecution,
  UnconfirmedCommit,
} from '../runtime/concepts.js';
import { createExecution } from '../runtime/execution.js';
import type { MachineOptions } from '../options.js';
import { decodeSnapshot, pendingWork } from './snapshot.js';
import { failedDeliveryRetryMs } from '../runtime/timers.js';
import {
  keysWithLiveWork,
  readDeletionSequence,
  readMachine,
  readRevision,
  writeDeletionSequence,
} from './store.js';

export const defaultKey = '';

export const publicKey = (key: string): string | undefined =>
  key === defaultKey ? undefined : key;

export const alreadyDue = 0;

const stopsActors = (task: AfterCommitTask): boolean =>
  task.kind === 'stopActors' ||
  (task.kind === 'actorEffect' && task.effect.effect.type === '@xstate.stop');

type InstanceHooks = {
  performTask: (instance: LoadedInstance, task: AfterCommitTask) => void;
  deliverActorEvent: (delivery: ActorEvent) => void;
  scheduleTimer: (
    sourceActorAddress: string,
    timer: TimerKey,
    delayMs: number
  ) => void;
  cancelTimer: (sourceActorAddress: string, timer: TimerKey) => void;
  inspect: ((event: InspectionEvent) => void) | undefined;
  afterCommitsChecked: () => void;
};

export class Instances {
  readonly #engine: Engine;
  readonly #options: MachineOptions;
  readonly #hooks: InstanceHooks;
  readonly #loaded = new Map<string, LoadedInstance>();
  /** Keys whose stored snapshot holds a child actor that has not finished. */
  readonly #withLiveWork = new Set<string>();
  #scannedLiveWork = false;
  /**
   * Keys whose stored child actors no object instance runs, each with the
   * time from which they may be started again.
   */
  readonly #interrupted = new Map<string, number>();
  readonly #unconfirmed = new Set<LoadedInstance>();
  /** Unconfirmed deletions with a sequence number, while it may still stand. */
  readonly #unconfirmedDeletions = new Set<UnconfirmedCommit>();
  #deletedStartsDuringTimerPass: Map<string, string> | undefined;
  #lastDeletionSequence = 0;
  #checkQueued = false;
  #stopped = false;

  constructor(engine: Engine, options: MachineOptions, hooks: InstanceHooks) {
    this.#engine = engine;
    this.#options = options;
    this.#hooks = hooks;
  }

  load(key: string): LoadedInstance {
    const loaded = this.#loaded.get(key);

    if (loaded) {
      return loaded;
    }

    const instance: LoadedInstance = {
      key,
      execution: undefined,
      snapshot: undefined,
      revision: 0,
      startId: '',
      deletedRevision: 0,
      pendingActorRestarts: [],
      unconfirmed: [],
    };

    this.#read(instance, alreadyDue);

    // An instance without a row is kept from its first commit on: one that
    // is only read would otherwise stay in memory for good.
    if (instance.snapshot !== undefined) {
      this.#loaded.set(key, instance);
    }

    return instance;
  }

  loaded(): Iterable<LoadedInstance> {
    return this.#loaded.values();
  }

  deletedStartDuringTimerPass(key: string): string | undefined {
    return this.#deletedStartsDuringTimerPass?.get(key);
  }

  // Keeps only the first start id deleted for each key in the active timer pass
  // so subsequent deletions or restarts cannot mask the start that was listed.
  recordDeletedStart(key: string, startId: string): void {
    if (
      this.#deletedStartsDuringTimerPass !== undefined &&
      !this.#deletedStartsDuringTimerPass.has(key)
    ) {
      this.#deletedStartsDuringTimerPass.set(key, startId);
    }
  }

  withDeletedStartTracking<Result>(run: () => Result): Result {
    this.#deletedStartsDuringTimerPass = new Map();

    try {
      return run();
    } finally {
      this.#deletedStartsDuringTimerPass = undefined;
    }
  }

  newExecution(
    instance: LoadedInstance,
    transitionIndex: number
  ): MachineExecution {
    const hooks = this.#hooks;

    const execution: MachineExecution = createExecution(this.#options.machine, {
      initialTransitionIndex: transitionIndex,
      deliverActorEvent: (source, event) => {
        hooks.deliverActorEvent({
          kind: 'actorEvent',
          target: instance,
          execution,
          source,
          event,
        });
      },
      scheduleTimer: hooks.scheduleTimer,
      cancelTimer: hooks.cancelTimer,
      inspect: hooks.inspect,
    });

    return execution;
  }

  keysWithLiveWork(): ReadonlySet<string> {
    if (!this.#scannedLiveWork) {
      this.scanLiveWork();
    }

    return this.#withLiveWork;
  }

  /** An async rollback can restore live work after its actor was stopped or deleted. */
  scanLiveWork(): void {
    const stored = keysWithLiveWork(this.#engine.sql, this.#options.channel);

    for (const key of stored) {
      if (this.#withLiveWork.has(key)) {
        continue;
      }

      this.#withLiveWork.add(key);

      if (!this.#interrupted.has(key)) {
        this.#interrupted.set(key, alreadyDue);
      }
    }

    this.#scannedLiveWork = true;
  }

  /** The keys whose stored child actors no object instance runs. */
  interrupted(): ReadonlyMap<string, number> {
    this.keysWithLiveWork();

    return this.#interrupted;
  }

  loadForRecovery(
    key: string,
    phase: 'schedule' | 'alarm'
  ): LoadedInstance | undefined {
    if ((this.#interrupted.get(key) ?? alreadyDue) > Date.now()) {
      return undefined;
    }

    try {
      const loaded = this.#loaded.get(key);

      // Scheduling runs inside commits. Only the alarm can reconcile a later
      // rollback before restarting actors or deleting the object's storage.
      if (loaded && phase === 'alarm') {
        this.sync(loaded);
      }

      return loaded ?? this.load(key);
    } catch (error) {
      if (!(error instanceof MachineSnapshotError)) {
        throw error;
      }

      this.#interrupted.set(key, Date.now() + failedDeliveryRetryMs);
      reportFailure(
        'durability.machine.restore_failed',
        {
          machine: this.#options.machine.id,
          channel: this.#options.channel,
          key,
        },
        error
      );

      return undefined;
    }
  }

  retryActorRestart(
    instance: LoadedInstance,
    restart: LoadedInstance['pendingActorRestarts'][number],
    restartAt: number
  ): void {
    const { effect } = restart;

    if (instance.snapshot?.children[effect.id] !== effect.actor) {
      return;
    }

    instance.pendingActorRestarts.push(restart);
    this.#interrupted.set(instance.key, restartAt);
  }

  clearInterrupted(key: string): void {
    this.#interrupted.delete(key);
  }

  /** Records whether the instance's stored snapshot holds a child actor that has not finished. */
  setLiveWork(instance: LoadedInstance, hasLiveWork: boolean): void {
    if (hasLiveWork) {
      this.#withLiveWork.add(instance.key);
    } else {
      this.#withLiveWork.delete(instance.key);
      this.#interrupted.delete(instance.key);
    }
  }

  commit<Written>(
    instance: LoadedInstance,
    write: (sql: SqlStorage) => Written
  ): Written {
    const before = { ...instance };
    const hadLiveWork = this.#withLiveWork.has(instance.key);
    const restartAt = this.#interrupted.get(instance.key);
    const wasLoaded = this.#loaded.has(instance.key);

    this.#loaded.set(instance.key, instance);

    try {
      return this.#engine.commit(write);
    } catch (error) {
      Object.assign(instance, before);
      this.setLiveWork(instance, hadLiveWork);

      if (restartAt !== undefined) {
        this.#interrupted.set(instance.key, restartAt);
      }

      if (!wasLoaded) {
        this.#loaded.delete(instance.key);
      }

      throw error;
    }
  }

  /**
   * Holds the tasks of the commit that just returned until it is confirmed.
   * `deletionSequence` is the number a deletion wrote with
   * {@link nextDeletionSequence}.
   */
  deferUntilConfirmed(
    instance: LoadedInstance,
    tasks: AfterCommitTask[],
    deletionSequence?: number
  ): void {
    const commit: UnconfirmedCommit = { revision: instance.revision, tasks };

    if (deletionSequence !== undefined) {
      commit.deletionSequence = deletionSequence;
      this.#unconfirmedDeletions.add(commit);
    }

    instance.unconfirmed.push(commit);
    this.#unconfirmed.add(instance);
    this.#queueCheck();
  }

  /**
   * Writes the channel's next deletion sequence number, inside the commit of
   * a deletion, and returns it. A deletion of an instance created in the same
   * turn leaves no row whether the turn's commits stand or are rolled back,
   * which the revision cannot tell apart: the stored number can. Numbers only
   * grow, and none is written twice, also after a rollback.
   */
  nextDeletionSequence(sql: SqlStorage): number {
    const { channel } = this.#options;
    const stored = readDeletionSequence(sql, channel);

    this.#markRolledBackDeletions(stored);

    const sequence = Math.max(stored, this.#lastDeletionSequence) + 1;
    writeDeletionSequence(sql, channel, sequence);
    this.#lastDeletionSequence = sequence;

    return sequence;
  }

  sync(instance: LoadedInstance): void {
    if (this.#stopped) {
      throw new DurabilityDestroyedError();
    }

    const { channel } = this.#options;
    const sql = this.#engine.sql;
    const stored = readRevision(sql, channel, instance.key);

    const hasUnconfirmedDeletion = instance.unconfirmed.some((commit) =>
      this.#unconfirmedDeletions.has(commit)
    );

    if (stored === 0 && hasUnconfirmedDeletion) {
      this.#markRolledBackDeletions(readDeletionSequence(sql, channel));
    }

    const firstRolledBack = instance.unconfirmed.findIndex(
      (commit) => commit.rolledBack === true
    );

    if (stored === instance.revision && firstRolledBack === -1) {
      return;
    }

    // A rollback undoes the latest commits, so the ones that stand are those
    // up to the last that wrote the stored revision, and none from a deletion
    // known to be rolled back. A deletion leaves revision 0, which is why
    // this cannot compare revisions by size.
    const candidates =
      firstRolledBack === -1
        ? instance.unconfirmed
        : instance.unconfirmed.slice(0, firstRolledBack);

    let confirmedCount = 0;

    for (const [index, commit] of candidates.entries()) {
      if (commit.revision === stored) {
        confirmedCount = index + 1;
      }
    }

    const rolledBack = instance.unconfirmed.slice(confirmedCount);
    instance.unconfirmed = instance.unconfirmed.slice(0, confirmedCount);

    // The rolled-back commits had not stopped the child actors they left
    // yet, and the snapshot in memory no longer holds those actors. They
    // belong to the execution that is dropped, so they are stopped before it
    // is, and the stored ones are started again like the rest.
    for (const commit of rolledBack) {
      this.#unconfirmedDeletions.delete(commit);

      for (const task of commit.tasks.filter(stopsActors)) {
        this.#hooks.performTask(instance, task);
      }
    }

    this.reload(instance, alreadyDue);

    this.#hooks.performTask(instance, {
      kind: 'emit',
      event: { type: 'rolled_back' },
    });
  }

  /**
   * Drops what memory holds of an instance and reads its row again. The
   * child actors that ran belong to the dropped execution, so they are
   * stopped, and the stored ones are started again from `restartAt` on.
   */
  reload(instance: LoadedInstance, restartAt: number): void {
    if (instance.snapshot !== undefined) {
      this.#hooks.performTask(instance, {
        kind: 'stopActors',
        snapshot: instance.snapshot,
      });
    }

    this.#read(instance, restartAt);
  }

  stop(): void {
    this.#stopped = true;
    // Pending stops may be the only references to actors removed from the snapshot.
    this.#checkCommits();
  }

  #read(instance: LoadedInstance, restartAt: number): void {
    const { channel, machine } = this.#options;
    const row = readMachine(this.#engine.sql, channel, instance.key);

    if (row === undefined) {
      instance.revision = 0;
      instance.startId = '';
      instance.pendingActorRestarts = [];
      instance.execution = undefined;
      instance.snapshot = undefined;
      this.setLiveWork(instance, false);

      return;
    }

    const execution = this.newExecution(instance, row.transition_index);

    try {
      const stored = decodeSnapshot(row.snapshot, machine.version);
      const [snapshot, effects] = execution.restore(stored.persisted);

      if (
        stored.beforeMigration !== undefined &&
        pendingWork(execution.checkpoint(snapshot).snapshot) !==
          stored.beforeMigration
      ) {
        throw new Error(
          'A snapshot migration must preserve pending timers and active actor IDs'
        );
      }

      instance.revision = row.revision;
      instance.startId = row.start_id;
      instance.pendingActorRestarts = [];

      // The other effects re-arm the timers, whose rows already stand.
      for (const restored of effects) {
        const { effect } = restored;

        if (effect.kind === 'builtin' && effect.type === '@xstate.start') {
          instance.pendingActorRestarts.push({ ...restored, effect });
        }
      }

      instance.execution = execution;
      instance.snapshot = snapshot;
      this.setLiveWork(instance, stored.hasLiveWork);

      if (stored.hasLiveWork) {
        this.#interrupted.set(instance.key, restartAt);
      }
    } catch (cause) {
      throw new MachineSnapshotError(
        `Machine "${machine.id}" cannot restore its stored snapshot`,
        cause
      );
    }
  }

  /**
   * Marks the unconfirmed deletions whose sequence number is above the
   * stored one as rolled back. Every read of the number looks at all of
   * them: a deletion that stands later raises the number past those rolled
   * back before it.
   */
  #markRolledBackDeletions(storedSequence: number): void {
    for (const commit of this.#unconfirmedDeletions) {
      if ((commit.deletionSequence ?? 0) > storedSequence) {
        commit.rolledBack = true;
        this.#unconfirmedDeletions.delete(commit);
      }
    }
  }

  #queueCheck(): void {
    if (this.#checkQueued) {
      return;
    }

    this.#checkQueued = true;

    queueMicrotask(() => {
      this.#checkQueued = false;

      try {
        this.#checkCommits();
      } catch (error) {
        reportFailure(
          'durability.machine.check_failed',
          { machine: this.#options.machine.id },
          error
        );
      }
    });
  }

  #checkCommits(): void {
    const instances = [...this.#unconfirmed];
    this.#unconfirmed.clear();

    for (const instance of instances) {
      if (!this.#stopped) {
        this.sync(instance);
      }

      const confirmed = instance.unconfirmed;
      instance.unconfirmed = [];

      for (const commit of confirmed) {
        this.#unconfirmedDeletions.delete(commit);
      }

      for (const task of confirmed.flatMap((commit) => commit.tasks)) {
        if (!this.#stopped || stopsActors(task)) {
          this.#hooks.performTask(instance, task);
        }
      }

      if (
        instance.snapshot === undefined &&
        instance.unconfirmed.length === 0 &&
        this.#loaded.get(instance.key) === instance
      ) {
        this.#loaded.delete(instance.key);
      }
    }

    this.#hooks.afterCommitsChecked();
  }
}
