import type { EventObject, InspectionEvent, TimerKey } from 'xstate';
import {
  DurabilityDestroyedError,
  MachineSnapshotError,
  reportFailure,
} from '../errors.js';
import type { Engine } from '../scheduler/index.js';
import type {
  AfterCommitTask,
  LoadedInstance,
  MachineExecution,
} from './concepts.js';
import { createExecution } from './execution.js';
import type { MachineOptions } from './options.js';
import { decodeSnapshot } from './snapshot.js';
import { keysWithLiveWork, readMachine, readRevision } from './store.js';

export const defaultKey = '';

export const publicKey = (key: string): string | undefined =>
  key === defaultKey ? undefined : key;

/** A restart time that is due whenever it is looked at. */
const atOnce = 0;

type InstanceHooks = {
  /** Carries out one task of a confirmed commit. */
  performTask: (instance: LoadedInstance, task: AfterCommitTask) => void;
  /** Applies what a running child actor sends its machine. */
  deliverActorEvent: (instance: LoadedInstance, event: EventObject) => void;
  /** `source` is the address of the actor that set the timer. */
  scheduleTimer: (source: string, timer: TimerKey, delayMs: number) => void;
  cancelTimer: (source: string, timer: TimerKey) => void;
  /** Absent when the application inspects nothing. */
  inspect: ((event: InspectionEvent) => void) | undefined;
  /** Called once the commits of a turn are checked and their tasks done. */
  afterCheck: () => void;
};

/**
 * The machine's instances as this object instance holds them in memory, and
 * the check that keeps that memory in line with what is stored.
 */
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
  /** Instances with unconfirmed commits. */
  readonly #unconfirmed = new Set<LoadedInstance>();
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
      deletedRevision: 0,
      restart: [],
      unconfirmed: [],
    };

    this.#read(instance, atOnce);
    this.#loaded.set(key, instance);

    return instance;
  }

  loaded(): Iterable<LoadedInstance> {
    return this.#loaded.values();
  }

  /** A new execution for an instance, whose timers and child actors come back to it. */
  newExecution(
    instance: LoadedInstance,
    transitionIndex: number
  ): MachineExecution {
    const hooks = this.#hooks;

    return createExecution(this.#options.machine, {
      transitionIndex,
      deliverActorEvent: (event) => {
        hooks.deliverActorEvent(instance, event);
      },
      scheduleTimer: hooks.scheduleTimer,
      cancelTimer: hooks.cancelTimer,
      inspect: hooks.inspect,
    });
  }

  /**
   * The keys whose stored snapshot holds a child actor that has not
   * finished. The first call reads them from storage; every commit keeps
   * them current afterwards.
   */
  keysWithLiveWork(): ReadonlySet<string> {
    if (!this.#scannedLiveWork) {
      this.#scannedLiveWork = true;

      for (const key of keysWithLiveWork(
        this.#engine.sql,
        this.#options.channel
      )) {
        this.#withLiveWork.add(key);
        this.#interrupted.set(key, atOnce);
      }
    }

    return this.#withLiveWork;
  }

  /** The keys whose stored child actors no object instance runs. */
  interrupted(): ReadonlyMap<string, number> {
    this.keysWithLiveWork();

    return this.#interrupted;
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

  /** Runs a commit that changes an instance, and puts its memory back if the commit fails. */
  commit<Written>(
    instance: LoadedInstance,
    write: (sql: SqlStorage) => Written
  ): Written {
    const before = { ...instance };
    const hadLiveWork = this.#withLiveWork.has(instance.key);
    const restartAt = this.#interrupted.get(instance.key);

    try {
      return this.#engine.commit(write);
    } catch (error) {
      Object.assign(instance, before);
      this.setLiveWork(instance, hadLiveWork);

      if (restartAt !== undefined) {
        this.#interrupted.set(instance.key, restartAt);
      }

      throw error;
    }
  }

  /** Holds the tasks of the commit that just returned until it is confirmed. */
  deferUntilConfirmed(
    instance: LoadedInstance,
    tasks: AfterCommitTask[]
  ): void {
    instance.unconfirmed.push({ revision: instance.revision, tasks });
    this.#unconfirmed.add(instance);
    this.#queueCheck();
  }

  /**
   * Makes memory hold the stored instance. A transaction of the caller that
   * rolls back after a commit returned also undoes the instance's row, which
   * nothing reports: memory is then ahead of storage, and only the stored
   * revision tells. The rolled-back commits are dropped with their tasks.
   */
  sync(instance: LoadedInstance): void {
    if (this.#stopped) {
      throw new DurabilityDestroyedError();
    }

    const { channel } = this.#options;
    const stored = readRevision(this.#engine.sql, channel, instance.key);

    if (stored === instance.revision) {
      return;
    }

    this.reload(instance, atOnce);

    // A rollback undoes the latest commits, so the ones that stand are those
    // up to the last that wrote the stored revision. A deletion leaves
    // revision 0, which is why this cannot compare revisions by size.
    let confirmedCount = 0;

    for (const [index, commit] of instance.unconfirmed.entries()) {
      if (commit.revision === instance.revision) {
        confirmedCount = index + 1;
      }
    }

    const rolledBack = instance.unconfirmed.slice(confirmedCount);
    instance.unconfirmed = instance.unconfirmed.slice(0, confirmedCount);

    // A deletion that rolled back had not stopped the child actors yet. They
    // belong to the execution that was dropped, so they are stopped now, and
    // the stored ones are started again like the rest.
    for (const task of rolledBack.flatMap((commit) => commit.tasks)) {
      if (task.kind === 'stopActors') {
        this.#hooks.performTask(instance, task);
      }
    }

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

  /** Once stopped, the tables may be gone, so nothing is checked any more. */
  stop(): void {
    this.#stopped = true;
  }

  #read(instance: LoadedInstance, restartAt: number): void {
    const { channel, machine } = this.#options;
    const row = readMachine(this.#engine.sql, channel, instance.key);

    instance.revision = row?.revision ?? 0;
    instance.restart = [];

    if (row === undefined) {
      instance.execution = undefined;
      instance.snapshot = undefined;
      this.setLiveWork(instance, false);

      return;
    }

    const stored = decodeSnapshot(row.snapshot);
    const execution = this.newExecution(instance, row.transition_index);

    try {
      const [snapshot, effects] = execution.restore(stored.persisted);

      // The other effects re-arm the timers, whose rows already stand.
      for (const restored of effects) {
        const { effect } = restored;

        if (effect.kind === 'builtin' && effect.type === '@xstate.start') {
          instance.restart.push({ ...restored, effect });
        }
      }

      instance.execution = execution;
      instance.snapshot = snapshot;
    } catch (cause) {
      throw new MachineSnapshotError(
        `Machine "${machine.id}" cannot restore its stored snapshot`,
        cause
      );
    }

    this.setLiveWork(instance, stored.hasLiveWork);

    if (stored.hasLiveWork) {
      this.#interrupted.set(instance.key, restartAt);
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

  /**
   * Confirms the commits made since the last check, in a microtask: by then
   * the synchronous code around them has finished, and with it any
   * transaction of the caller that could still roll them back. The tasks of
   * the commits that stand are carried out.
   */
  #checkCommits(): void {
    if (this.#stopped) {
      return;
    }

    const instances = [...this.#unconfirmed];
    this.#unconfirmed.clear();

    for (const instance of instances) {
      this.sync(instance);

      const confirmed = instance.unconfirmed;
      instance.unconfirmed = [];

      for (const task of confirmed.flatMap((commit) => commit.tasks)) {
        this.#hooks.performTask(instance, task);
      }
    }

    this.#hooks.afterCheck();
  }
}
