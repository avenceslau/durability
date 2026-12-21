import type { SerializedError } from '../../shared/errors.js';
import type { DurableTable } from '../../shared/storage.js';
import type { Staging } from '../entries.js';
import * as v from 'valibot';

export const queueTable: DurableTable = {
  name: 'durability_outbox_queue',
  key: 'position',
};

const nonNegativeInteger = v.pipe(v.number(), v.safeInteger(), v.minValue(0));

const positionSchema = v.pipe(v.number(), v.safeInteger(), v.gtValue(0));

const entryRowSchema = v.object({
  position: positionSchema,
  entry_key: v.string(),
  payload: v.string(),
  attempt: nonNegativeInteger,
  next_attempt_at: nonNegativeInteger,
  created_at: nonNegativeInteger,
});

export type EntryRow = v.InferOutput<typeof entryRowSchema>;

const headTimeSchema = v.object({
  entry_key: v.string(),
  next_attempt_at: nonNegativeInteger,
});

export type HeadTime = v.InferOutput<typeof headTimeSchema>;

const positionRowSchema = v.object({ position: positionSchema });

const queuedRowSchema = v.object({
  position: positionSchema,
  created_at: nonNegativeInteger,
  generation_id: v.string(),
});

export const readHead = (
  sql: SqlStorage,
  channel: string
): EntryRow | undefined =>
  v.parse(
    v.optional(entryRowSchema),
    sql
      .exec(
        `SELECT position, entry_key, payload, attempt, next_attempt_at, created_at
         FROM durability_outbox_queue
         WHERE channel = ?
         ORDER BY position
         LIMIT 1`,
        channel
      )
      .toArray()[0]
  );

export const readHeadTime = (
  sql: SqlStorage,
  channel: string
): HeadTime | undefined =>
  v.parse(
    v.optional(headTimeSchema),
    sql
      .exec(
        `SELECT entry_key, next_attempt_at FROM durability_outbox_queue
         WHERE channel = ?
         ORDER BY position
         LIMIT 1`,
        channel
      )
      .toArray()[0]
  );

/**
 * The entry the channel holds under `key`. No index is kept for it, since
 * each index entry is one more row written by every stage and settlement:
 * the lookup reads the channel's stored entries instead, which are few
 * unless its deliveries fall behind.
 */
export const readQueued = (
  sql: SqlStorage,
  channel: string,
  key: string
): Staging | undefined => {
  const queued = v.parse(
    v.optional(queuedRowSchema),
    sql
      .exec(
        `SELECT position, created_at, generation_id FROM durability_outbox_queue
         WHERE channel = ? AND entry_key = ?
         LIMIT 1`,
        channel,
        key
      )
      .toArray()[0]
  );

  if (queued === undefined) {
    return undefined;
  }

  return {
    key,
    generation: queued.position,
    generationId: queued.generation_id,
    stagedAt: queued.created_at,
    isNew: false,
  };
};

export const deleteEntry = (
  sql: SqlStorage,
  channel: string,
  row: EntryRow
): boolean =>
  sql
    .exec(
      `DELETE FROM durability_outbox_queue
       WHERE channel = ? AND position = ? AND entry_key = ?
       RETURNING position`,
      channel,
      row.position,
      row.entry_key
    )
    .toArray().length > 0;

type EntryRetry = {
  attempt: number;
  nextAttemptAt: number;
  error: SerializedError;
};

export const retryEntry = (
  sql: SqlStorage,
  channel: string,
  row: EntryRow,
  retry: EntryRetry
): boolean =>
  sql
    .exec(
      `UPDATE durability_outbox_queue
       SET attempt = ?, next_attempt_at = ?, last_error = ?, last_error_name = ?
       WHERE channel = ? AND position = ? AND entry_key = ?
       RETURNING position`,
      retry.attempt,
      retry.nextAttemptAt,
      retry.error.message,
      retry.error.name,
      channel,
      row.position,
      row.entry_key
    )
    .toArray().length > 0;

export function insertEntry(
  sql: SqlStorage,
  channel: string,
  key: string,
  serializedPayload: string
): Staging {
  const generationId = crypto.randomUUID();
  const stagedAt = Date.now();

  // The position only orders the entries the channel holds: a channel that
  // empties starts again at 1.
  const { position } = v.parse(
    positionRowSchema,
    sql
      .exec(
        `INSERT INTO durability_outbox_queue
             (channel, position, entry_key, payload, next_attempt_at, created_at,
              generation_id)
           SELECT ?, COALESCE(MAX(position), 0) + 1, ?, ?, ?, ?, ?
           FROM durability_outbox_queue WHERE channel = ?
           RETURNING position`,
        channel,
        key,
        serializedPayload,
        stagedAt,
        stagedAt,
        generationId,
        channel
      )
      .one()
  );

  return {
    key,
    generation: position,
    generationId,
    stagedAt,
    isNew: true,
  };
}
