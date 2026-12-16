import type { Snapshot } from 'xstate';
import * as v from 'valibot';
import { serializeError } from '../errors.js';
import { isPlainObject, toJson } from '../serialization.js';

const persistedSnapshotSchema = v.looseObject({
  status: v.picklist(['active', 'done', 'error', 'stopped']),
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

/** What is written of a snapshot: XState's persisted form, and what the row repeats of it. */
export type StoredSnapshot = {
  json: string;
  /** Whether a child actor of the snapshot has not finished. */
  hasLiveWork: boolean;
};

/** A value with every error in it replaced by the error's name and message. */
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

/**
 * A child actor that failed holds its error in its snapshot, and an error is
 * not JSON. Its name and message are what is stored of it. An error anywhere
 * else, such as in the context, still fails the write.
 */
const withStoredErrors = (persisted: Snapshot<unknown>): object =>
  'children' in persisted
    ? { ...persisted, children: withErrorsAsJson(persisted.children) }
    : persisted;

/**
 * The stored form of XState's persisted snapshot. Throws when context,
 * output or a child actor's input is not JSON.
 */
export const encodeSnapshot = (
  persisted: Snapshot<unknown>
): StoredSnapshot => {
  const json = toJson(withStoredErrors(persisted));

  return {
    json: JSON.stringify(json),
    hasLiveWork: hasLiveWork(v.parse(persistedSnapshotSchema, json)),
  };
};

/** The stored JSON, parsed for XState to restore. */
export const decodeSnapshot = (
  json: string
): { persisted: Snapshot<unknown>; hasLiveWork: boolean } => {
  const parsed: unknown = JSON.parse(json);

  return {
    // SAFETY: the row was written from XState's own persisted snapshot, and
    // XState validates it again when it restores it.
    persisted: parsed as Snapshot<unknown>,
    hasLiveWork: hasLiveWork(v.parse(persistedSnapshotSchema, parsed)),
  };
};
