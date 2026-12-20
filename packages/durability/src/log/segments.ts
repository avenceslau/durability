import * as v from 'valibot';
import { logRecordRowSchema, readBounds } from './records.js';

const oldestRowSchema = v.pick(logRecordRowSchema, [
  'offset',
  'bytes',
  'appended_at',
]);

export type LogRecordMetadata = v.InferOutput<typeof oldestRowSchema>;

const removedRowSchema = v.pick(logRecordRowSchema, ['offset', 'bytes']);

/** One contiguous run of records moved out of the object into cold storage. */
const logSegmentRowSchema = v.object({
  first_offset: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  last_offset: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  locator: v.string(),
  bytes: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  flushed_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

type LogSegmentRow = v.InferOutput<typeof logSegmentRowSchema>;

const pendingFlushRowSchema = v.object({
  first_offset: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  last_offset: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

export type PendingFlushRow = v.InferOutput<typeof pendingFlushRowSchema>;

const discardedRowSchema = v.object({
  count: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  bytes: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

const totalBytesRowSchema = v.object({
  total_bytes: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

const countRowSchema = v.pick(discardedRowSchema, ['count']);

export const countRecords = (sql: SqlStorage, channel: string): number =>
  v.parse(
    countRowSchema,
    sql
      .exec(
        'SELECT COUNT(*) AS count FROM durability_log_records WHERE channel = ?',
        channel
      )
      .toArray()[0]
  ).count;

/** Bytes of record payloads held in the object, excluding flushed segments. */
export const totalBytes = (sql: SqlStorage, channel: string): number =>
  v.parse(
    totalBytesRowSchema,
    sql
      .exec(
        `SELECT COALESCE(
           (SELECT total_bytes FROM durability_log_seq WHERE channel = ?),
           0
         ) AS total_bytes`,
        channel
      )
      .toArray()[0]
  ).total_bytes;

export const listOldestRecordMetadata = (
  sql: SqlStorage,
  channel: string,
  limit: number
): LogRecordMetadata[] =>
  v.parse(
    v.array(oldestRowSchema),
    sql
      .exec(
        `SELECT "offset", bytes, appended_at FROM durability_log_records
         WHERE channel = ?
         ORDER BY "offset" ASC
         LIMIT ?`,
        channel,
        limit
      )
      .toArray()
  );

/**
 * Deletes at most `limit` records below `through`, oldest first, and returns
 * how many were removed. Runs inside the caller's transaction.
 */
export const trimThrough = (
  sql: SqlStorage,
  channel: string,
  through: number,
  limit: number
): number => {
  const removed = v.parse(
    v.array(removedRowSchema),
    sql
      .exec(
        `DELETE FROM durability_log_records
         WHERE channel = ?1 AND "offset" IN (
           SELECT "offset" FROM durability_log_records
           WHERE channel = ?1 AND "offset" < ?2
           ORDER BY "offset" ASC
           LIMIT ?3
         )
         RETURNING "offset", bytes`,
        channel,
        through,
        limit
      )
      .toArray()
  );

  if (removed.length === 0) {
    return 0;
  }

  // The oldest records were removed, so none is left at or below the highest.
  sql.exec(
    `DELETE FROM durability_log_parts WHERE channel = ? AND "offset" <= ?`,
    channel,
    removed.reduce((highest, row) => Math.max(highest, row.offset), 0)
  );

  sql.exec(
    `UPDATE durability_log_seq SET total_bytes = MAX(0, total_bytes - ?)
     WHERE channel = ?`,
    removed.reduce((total, row) => total + row.bytes, 0),
    channel
  );

  return removed.length;
};

/**
 * Deletes at most `limit` of the oldest records below `through` without
 * reading them back, and returns how many were removed. Runs inside the
 * caller's transaction.
 */
export const discardBelow = (
  sql: SqlStorage,
  channel: string,
  through: number,
  limit: number
): number => {
  // Records leave from the oldest end only, so the ones held are consecutive.
  const end = Math.min(through, readBounds(sql, channel).hotOffset + limit);

  const held = v.parse(
    discardedRowSchema,
    sql
      .exec(
        `SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes
         FROM durability_log_records
         WHERE channel = ? AND "offset" < ?`,
        channel,
        end
      )
      .toArray()[0]
  );

  if (held.count === 0) {
    return 0;
  }

  sql.exec(
    `DELETE FROM durability_log_records WHERE channel = ? AND "offset" < ?`,
    channel,
    end
  );
  sql.exec(
    `DELETE FROM durability_log_parts WHERE channel = ? AND "offset" < ?`,
    channel,
    end
  );
  sql.exec(
    `UPDATE durability_log_seq SET total_bytes = MAX(0, total_bytes - ?)
     WHERE channel = ?`,
    held.bytes,
    channel
  );

  // A write already in flight must not publish the discarded prefix.
  clearPendingFlush(sql, channel);

  return held.count;
};

/** Records where a flushed run now lives, so a read can rehydrate it. */
export const insertSegment = (
  sql: SqlStorage,
  channel: string,
  row: LogSegmentRow
): void => {
  sql.exec(
    `INSERT INTO durability_log_segments
       (channel, first_offset, last_offset, locator, bytes, flushed_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(channel, first_offset) DO UPDATE SET
       last_offset = excluded.last_offset,
       locator = excluded.locator,
       bytes = excluded.bytes,
       flushed_at = excluded.flushed_at`,
    channel,
    row.first_offset,
    row.last_offset,
    row.locator,
    row.bytes,
    row.flushed_at
  );
};

export const readPendingFlush = (
  sql: SqlStorage,
  channel: string
): PendingFlushRow | undefined =>
  v.parse(
    v.optional(pendingFlushRowSchema),
    sql
      .exec(
        `SELECT first_offset, last_offset FROM durability_log_pending_flushes
         WHERE channel = ?`,
        channel
      )
      .toArray()[0]
  );

export const setPendingFlush = (
  sql: SqlStorage,
  channel: string,
  row: PendingFlushRow
): void => {
  sql.exec(
    `INSERT INTO durability_log_pending_flushes
       (channel, first_offset, last_offset)
     VALUES (?, ?, ?)
     ON CONFLICT(channel) DO UPDATE SET
       first_offset = excluded.first_offset,
       last_offset = excluded.last_offset`,
    channel,
    row.first_offset,
    row.last_offset
  );
};

export const clearPendingFlush = (sql: SqlStorage, channel: string): void => {
  sql.exec(
    'DELETE FROM durability_log_pending_flushes WHERE channel = ?',
    channel
  );
};

/** The segment holding an offset, if that offset was flushed. */
export const findSegment = (
  sql: SqlStorage,
  channel: string,
  offset: number
): LogSegmentRow | undefined =>
  v.parse(
    v.optional(logSegmentRowSchema),
    sql
      .exec(
        `SELECT * FROM durability_log_segments
         WHERE channel = ?1 AND first_offset <= ?2 AND last_offset >= ?2
         LIMIT 1`,
        channel,
        offset
      )
      .toArray()[0]
  );

export const forgetSegmentsBefore = (
  sql: SqlStorage,
  channel: string,
  offset: number
): number =>
  sql
    .exec(
      `DELETE FROM durability_log_segments
         WHERE channel = ? AND last_offset < ?
         RETURNING first_offset`,
      channel,
      offset
    )
    .toArray().length;
