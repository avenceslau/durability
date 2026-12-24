import type { Snapshot } from 'xstate';
import * as v from 'valibot';
import { MachineSnapshotError } from '../errors.ts';
import { serializeError } from '../../shared/errors.ts';
import type { MachineOptions } from '../options.ts';
import type { LoadedInstance, MachineExecution } from '../runtime/concepts.ts';
import type { MachineRow } from './store.ts';
import { isPlainObject, toJson } from '../../shared/serialization.ts';

const persistedSnapshotSchema = v.looseObject({
  status: v.picklist(['active', 'done', 'error', 'stopped']),
  machine: v.optional(v.object({ version: v.optional(v.string()) })),
  timers: v.optional(v.array(v.unknown()), []),
  children: v.optional(
    v.record(
      v.string(),
      v.looseObject({ snapshot: v.looseObject({ status: v.string() }) })
    ),
    {}
  ),
});

/** Whether a child actor of a persisted snapshot has not finished. */
const hasLiveWork = (
  persisted: v.InferOutput<typeof persistedSnapshotSchema>
): boolean =>
  Object.values(persisted.children).some(
    (child) => child.snapshot.status === 'active'
  );

export type StoredSnapshot = {
  json: string;
  /** Whether a child actor of the snapshot has not finished. */
  hasLiveWork: boolean;
};

const withErrorsAsJson = (value: unknown): unknown => {
  if (value instanceof Error) {
    return serializeError(value);
  }

  if (Array.isArray(value)) {
    return value.map(withErrorsAsJson);
  }

  // Anything else that is not JSON is left for the write to refuse.
  if (!isPlainObject(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).map(([field, item]) => [
      field,
      withErrorsAsJson(item),
    ])
  );
};

export const encodeSnapshot = (
  persisted: Snapshot<unknown>
): StoredSnapshot => {
  // A child actor that failed holds its error in its snapshot, and an error
  // is not JSON. Its name and message are what is stored of it. An error
  // anywhere else, such as in the context, still fails the write.
  const json = toJson(
    'children' in persisted
      ? { ...persisted, children: withErrorsAsJson(persisted.children) }
      : persisted
  );

  return {
    json: JSON.stringify(json),
    hasLiveWork: hasLiveWork(v.parse(persistedSnapshotSchema, json)),
  };
};

const pendingWork = (snapshot: Snapshot<unknown>): string => {
  const persisted = v.parse(persistedSnapshotSchema, snapshot);

  const actors = Object.keys(persisted.children)
    .filter((id) => persisted.children[id]?.snapshot.status === 'active')
    .sort();

  const { timers } = persisted;

  if (persisted.status !== 'active' && (timers.length || actors.length)) {
    throw new Error('An inactive machine cannot own pending timers or actors');
  }

  return JSON.stringify({ timers, actors });
};

const decodeSnapshot = (json: string, version: string | undefined) => {
  const parsed: unknown = JSON.parse(json);
  const stored = v.parse(persistedSnapshotSchema, parsed);

  // SAFETY: XState validates the remaining fields when restoring its own snapshot.
  const persisted = parsed as Snapshot<unknown>;

  return {
    persisted,
    hasLiveWork: hasLiveWork(stored),
    // Capture this before a migration can mutate its input.
    beforeMigration:
      stored.machine?.version === version ? undefined : pendingWork(persisted),
  };
};

export function restoreInstance(
  instance: LoadedInstance,
  execution: MachineExecution,
  row: MachineRow,
  machine: MachineOptions['machine']
): boolean {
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

    return stored.hasLiveWork;
  } catch (cause) {
    throw new MachineSnapshotError(
      `Machine "${machine.id}" cannot restore its stored snapshot`,
      cause
    );
  }
}
