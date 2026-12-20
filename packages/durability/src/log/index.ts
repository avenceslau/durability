import { LogAppendError, LogLeaseError, LogTruncatedError } from './errors.js';
import * as v from 'valibot';
import { traceMethods } from '../shared/dev.js';
import { reportFailure, serializeError } from '../shared/errors.js';
import {
  RoutingLoad,
  type EnqueueResult,
  type LoadSnapshot,
} from '../routing/load.js';
import {
  durabilityLogLeaseMigrations,
  durabilityLogMigrations,
} from './migrations.js';
import { retainedRanges } from './ranges.js';
import { migrateCapability } from '../shared/migrations.js';
import { assertPositiveInteger } from '../shared/policy.js';
import { isNonEmptyString } from '../shared/predicates.js';
import {
  assertChannel,
  defaultChannel,
  engineFor,
  type Engine,
  type SchedulerAttachment,
} from '../scheduler/index.js';
import { deserialize, serialize } from '../shared/serialization.js';

const logRecordRowSchema = v.object({
  offset: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  dedup_key: v.string(),
  payload: v.string(),
  parts: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  bytes: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  appended_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

type LogRecordRow = v.InferOutput<typeof logRecordRowSchema>;

const oldestRowSchema = v.pick(logRecordRowSchema, [
  'offset',
  'bytes',
  'appended_at',
]);

type LogRecordMetadata = v.InferOutput<typeof oldestRowSchema>;

const removedRowSchema = v.pick(logRecordRowSchema, ['offset', 'bytes']);

const partRowSchema = v.object({
  data: v.string(),
});

/**
 * UTF-8 bytes of payload per row. A larger payload is split across the record
 * row and `durability_log_parts`: a Durable Object refuses a string of 2 MB or
 * more.
 */
const logPartBytes = 1024 * 1024;

const maxSegmentPayloadBytes = 64 * 1024 * 1024;

/**
 * Splits a payload into pieces of at most `logPartBytes` of UTF-8 each.
 * `encodeInto` stops before a character that does not fit, so a surrogate
 * pair is never split.
 */
const splitPayload = (
  encoder: TextEncoder,
  payload: string,
  bytes: number
): string[] => {
  if (bytes <= logPartBytes) {
    return [payload];
  }

  const buffer = new Uint8Array(logPartBytes);
  const parts: string[] = [];
  let rest = payload;

  while (rest.length > 0) {
    const { read } = encoder.encodeInto(rest, buffer);
    parts.push(rest.slice(0, read));
    rest = rest.slice(read);
  }

  return parts;
};

type LogAppendRow = {
  dedup_key: string;
  parts: string[];
  bytes: number;
};

const logCursorRowSchema = v.object({
  consumer: v.string(),
  offset: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  committed_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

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

type PendingFlushRow = v.InferOutput<typeof pendingFlushRowSchema>;

/**
 * One in-flight or settled range of offsets held by a consumer. A range is
 * redelivered under a fresh `batch_id`, so an ack from a previous holder is
 * rejected rather than advancing a range someone else now owns.
 */
const logLeaseRowSchema = v.object({
  batch_id: v.string(),
  consumer: v.string(),
  first_offset: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  last_offset: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  state: v.picklist(['active', 'pending', 'acked', 'skipped']),
  attempt: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
  expires_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  created_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

export type LogLeaseRow = v.InferOutput<typeof logLeaseRowSchema>;

type LogLeaseState = LogLeaseRow['state'];

const allocationRowSchema = v.object({
  allocated_offset: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

const offsetRowSchema = v.object({
  offset: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

const seqRowSchema = v.object({
  seq: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

const countRowSchema = v.object({
  count: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

const discardedRowSchema = v.object({
  count: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  bytes: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

const totalBytesRowSchema = v.object({
  total_bytes: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

const boundsRowSchema = v.object({
  hot: v.nullable(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
  cold: v.nullable(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
  next_offset: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

export type LogBounds = {
  /**
   * Lowest readable offset, counting flushed segments that can be rehydrated.
   * Equals `nextOffset` once nothing is readable.
   */
  oldestOffset: number;
  /** Lowest offset still held in the object rather than cold storage. */
  hotOffset: number;
  /** Offset the next appended record receives. */
  nextOffset: number;
};

/**
 * Inserts the batch and returns each record's offset in input order. A record
 * whose deduplication key is already present keeps its original offset and
 * consumes no new one, so a repeated append is idempotent while that record is
 * still held in the object. Runs inside the caller's transaction.
 */
const appendRecords = (
  sql: SqlStorage,
  channel: string,
  records: readonly LogAppendRow[],
  appendedAt: number
): number[] => {
  const assigned = new Map<string, number>();

  for (const record of records) {
    const existing = v.parse(
      v.optional(offsetRowSchema),
      sql
        .exec(
          `SELECT "offset" FROM durability_log_records
           WHERE channel = ? AND dedup_key = ? LIMIT 1`,
          channel,
          record.dedup_key
        )
        .toArray()[0]
    );

    if (existing !== undefined) {
      assigned.set(record.dedup_key, existing.offset);
    }
  }

  const fresh = records.filter((record) => !assigned.has(record.dedup_key));
  const distinct = [...new Map(fresh.map((row) => [row.dedup_key, row]))];

  if (distinct.length === 0) {
    return records.map((record) => assigned.get(record.dedup_key)!);
  }

  // A channel's counter row is created by its first append.
  const first = v.parse(
    seqRowSchema,
    sql
      .exec(
        `INSERT INTO durability_log_seq (channel, next_offset, total_bytes)
         VALUES (?, ?, 0)
         ON CONFLICT(channel) DO UPDATE
           SET next_offset = durability_log_seq.next_offset + excluded.next_offset
         RETURNING next_offset - ? AS seq`,
        channel,
        distinct.length,
        distinct.length
      )
      .toArray()[0]
  ).seq;

  let added = 0;
  distinct.forEach(([dedupKey, row], index) => {
    const offset = first + index;
    assigned.set(dedupKey, offset);
    added += row.bytes;
    const [inline = '', ...rest] = row.parts;

    sql.exec(
      `INSERT INTO durability_log_records
         (channel, "offset", dedup_key, payload, parts, bytes, appended_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      channel,
      offset,
      dedupKey,
      inline,
      rest.length,
      row.bytes,
      appendedAt
    );

    for (const [position, data] of rest.entries()) {
      sql.exec(
        `INSERT INTO durability_log_parts (channel, "offset", part, data)
         VALUES (?, ?, ?, ?)`,
        channel,
        offset,
        position + 1,
        data
      );
    }
  });
  sql.exec(
    `UPDATE durability_log_seq SET total_bytes = total_bytes + ?
     WHERE channel = ?`,
    added,
    channel
  );

  return records.map((record) => assigned.get(record.dedup_key)!);
};

const countWithinByteBudget = (
  sql: SqlStorage,
  channel: string,
  from: number,
  limit: number,
  maxBytes: number
): number =>
  takeWithinBytesIncludingFirst(
    v.parse(
      v.array(v.pick(logRecordRowSchema, ['bytes'])),
      sql
        .exec(
          `SELECT bytes FROM durability_log_records
           WHERE channel = ? AND "offset" >= ?
           ORDER BY "offset" ASC
           LIMIT ?`,
          channel,
          from,
          limit
        )
        .toArray()
    ),
    (row) => row.bytes,
    maxBytes
  ).length;

const readRecords = (
  sql: SqlStorage,
  channel: string,
  from: number,
  limit: number,
  maxBytes?: number
): LogRecordRow[] => {
  const count =
    maxBytes === undefined
      ? limit
      : countWithinByteBudget(sql, channel, from, limit, maxBytes);

  const rows = v.parse(
    v.array(logRecordRowSchema),
    sql
      .exec(
        `SELECT * FROM durability_log_records
         WHERE channel = ? AND "offset" >= ?
         ORDER BY "offset" ASC
         LIMIT ?`,
        channel,
        from,
        count
      )
      .toArray()
  );

  return rows.map((row) => {
    if (row.parts === 0) {
      return row;
    }

    const parts = v.parse(
      v.array(partRowSchema),
      sql
        .exec(
          `SELECT data FROM durability_log_parts
           WHERE channel = ? AND "offset" = ?
           ORDER BY part ASC`,
          channel,
          row.offset
        )
        .toArray()
    );

    return {
      ...row,
      payload: [row.payload, ...parts.map(({ data }) => data)].join(''),
    };
  });
};

// A discard can leave a gap. Only the nearest preceding segment can cover
// the request; otherwise resume at its successor.
const readBounds = (sql: SqlStorage, channel: string, from = 0): LogBounds => {
  const row = v.parse(
    boundsRowSchema,
    sql
      .exec(
        `SELECT
           hot,
           CASE
             WHEN ?2 = 0 THEN (
               SELECT MIN(first_offset) FROM durability_log_segments
               WHERE channel = ?1
             )
             WHEN ?2 < COALESCE(hot, next_offset) THEN (
               SELECT MIN(first_offset) FROM durability_log_segments
               WHERE channel = ?1 AND last_offset >= ?2
                 AND first_offset >= COALESCE(
                   (SELECT MAX(first_offset) FROM durability_log_segments
                    WHERE channel = ?1 AND first_offset <= ?2),
                   ?2
                 )
             )
           END AS cold,
           next_offset
         FROM (
           SELECT
             (SELECT MIN("offset") FROM durability_log_records
              WHERE channel = ?1) AS hot,
             COALESCE(
               (SELECT next_offset FROM durability_log_seq WHERE channel = ?1),
               0
             ) AS next_offset
         )`,
        channel,
        from
      )
      .toArray()[0]
  );

  const hotOffset = row.hot ?? row.next_offset;

  return {
    oldestOffset: Math.min(row.cold ?? hotOffset, hotOffset),
    hotOffset,
    nextOffset: row.next_offset,
  };
};

const countRecords = (sql: SqlStorage, channel: string): number =>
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
const totalBytes = (sql: SqlStorage, channel: string): number =>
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

const listOldestRecordMetadata = (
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
const trimThrough = (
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
const discardBelow = (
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
const insertSegment = (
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

const readPendingFlush = (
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

const setPendingFlush = (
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

const clearPendingFlush = (sql: SqlStorage, channel: string): void => {
  sql.exec(
    'DELETE FROM durability_log_pending_flushes WHERE channel = ?',
    channel
  );
};

/** The segment holding an offset, if that offset was flushed. */
const findSegment = (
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

const readCursors = (sql: SqlStorage, channel: string) =>
  v.parse(
    v.array(logCursorRowSchema),
    sql
      .exec(
        `SELECT * FROM durability_log_cursors
         WHERE channel = ?
         ORDER BY consumer`,
        channel
      )
      .toArray()
  );

const readCursor = (
  sql: SqlStorage,
  channel: string,
  consumer: string
): number | undefined =>
  v.parse(
    v.optional(offsetRowSchema),
    sql
      .exec(
        `SELECT "offset" FROM durability_log_cursors
           WHERE channel = ? AND consumer = ? LIMIT 1`,
        channel,
        consumer
      )
      .toArray()[0]
  )?.offset;

/** Advances a cursor, ignoring regressions so a late commit cannot rewind it. */
const commitCursor = (
  sql: SqlStorage,
  channel: string,
  consumer: string,
  offset: number,
  committedAt: number
): void => {
  sql.exec(
    `INSERT INTO durability_log_cursors
       (channel, consumer, "offset", committed_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(channel, consumer) DO UPDATE
       SET "offset" = excluded."offset", committed_at = excluded.committed_at
       WHERE excluded."offset" > durability_log_cursors."offset"`,
    channel,
    consumer,
    offset,
    committedAt
  );
};

/** Highest offset handed to a lease, which runs ahead of the commit. */
const readAllocation = (
  sql: SqlStorage,
  channel: string,
  consumer: string
): number | undefined =>
  v.parse(
    v.optional(allocationRowSchema),
    sql
      .exec(
        `SELECT allocated_offset FROM durability_log_allocations
           WHERE channel = ? AND consumer = ? LIMIT 1`,
        channel,
        consumer
      )
      .toArray()[0]
  )?.allocated_offset;

const setAllocation = (
  sql: SqlStorage,
  channel: string,
  consumer: string,
  offset: number
): void => {
  sql.exec(
    `INSERT INTO durability_log_allocations
       (channel, consumer, allocated_offset)
     VALUES (?, ?, ?)
     ON CONFLICT(channel, consumer) DO UPDATE
       SET allocated_offset = excluded.allocated_offset`,
    channel,
    consumer,
    offset
  );
};

const insertLease = (
  sql: SqlStorage,
  channel: string,
  row: LogLeaseRow
): void => {
  sql.exec(
    `INSERT INTO durability_log_leases
       (channel, batch_id, consumer, first_offset, last_offset, state, attempt,
        expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    channel,
    row.batch_id,
    row.consumer,
    row.first_offset,
    row.last_offset,
    row.state,
    row.attempt,
    row.expires_at,
    row.created_at
  );
};

const findClaimable = (
  sql: SqlStorage,
  channel: string,
  consumer: string,
  now: number
): LogLeaseRow | undefined =>
  v.parse(
    v.optional(logLeaseRowSchema),
    sql
      .exec(
        `SELECT * FROM durability_log_leases
         WHERE channel = ?1
           AND consumer = ?2
           AND (state = 'pending'
                OR (state = 'active' AND expires_at <= ?3))
         ORDER BY first_offset ASC
         LIMIT 1`,
        channel,
        consumer,
        now
      )
      .toArray()[0]
  );

/**
 * Oldest range owed redelivery: explicitly nacked, or held past its expiry.
 * Claiming rewrites its `batch_id`, fencing the previous holder.
 */
const claimExpired = (
  sql: SqlStorage,
  channel: string,
  consumer: string,
  now: number,
  batchId: string,
  expiresAt: number
): LogLeaseRow | undefined =>
  v.parse(
    v.optional(logLeaseRowSchema),
    sql
      .exec(
        `UPDATE durability_log_leases
         SET batch_id = ?1, state = 'active', expires_at = ?2
         WHERE channel = ?3 AND batch_id = (
           SELECT batch_id FROM durability_log_leases
           WHERE channel = ?3
             AND consumer = ?4
             AND (state = 'pending'
                  OR (state = 'active' AND expires_at <= ?5))
           ORDER BY first_offset ASC
           LIMIT 1
         )
         RETURNING *`,
        batchId,
        expiresAt,
        channel,
        consumer,
        now
      )
      .toArray()[0]
  );

const settleLease = (
  sql: SqlStorage,
  channel: string,
  consumer: string,
  batchId: string,
  state: LogLeaseState,
  expiresAt: number
): boolean =>
  sql
    .exec(
      `UPDATE durability_log_leases
       SET state = ?, expires_at = ?
       WHERE channel = ?
         AND batch_id = ?
         AND consumer = ?
         AND state = 'active'
       RETURNING batch_id`,
      state,
      expiresAt,
      channel,
      batchId,
      consumer
    )
    .toArray().length > 0;

/**
 * Ranges from `from` in offset order, so a commit can advance over the
 * unbroken run of settled ones and no further.
 */
const leasesFrom = (
  sql: SqlStorage,
  channel: string,
  consumer: string,
  from: number,
  limit: number
): LogLeaseRow[] =>
  v.parse(
    v.array(logLeaseRowSchema),
    sql
      .exec(
        `SELECT * FROM durability_log_leases
         WHERE channel = ? AND consumer = ? AND last_offset >= ?
         ORDER BY first_offset ASC
         LIMIT ?`,
        channel,
        consumer,
        from,
        limit
      )
      .toArray()
  );

/**
 * Deletes a consumer's settled ranges that end below an offset: the run a
 * commit just passed, and ranges retention trimmed entirely, which no commit
 * reaches. A range rather than a list of batch ids keeps the bindings constant
 * however many ranges waited behind a late ack.
 */
const deleteSettledBefore = (
  sql: SqlStorage,
  channel: string,
  consumer: string,
  offset: number
): void => {
  sql.exec(
    `DELETE FROM durability_log_leases
     WHERE channel = ?
       AND consumer = ?
       AND state IN ('acked', 'skipped')
       AND last_offset < ?`,
    channel,
    consumer,
    offset
  );
};

export type LogAppendInput<Body = unknown> = {
  body: Body;
  /**
   * Appending the same key twice returns the first offset instead of a second
   * record. Deduplication lasts only while the original record is retained.
   */
  deduplicationKey?: string;
};

export type LogRecord<Body = unknown> = {
  offset: number;
  deduplicationKey: string;
  body: Body;
  appendedAt: number;
};

export type LogPage<Body = unknown> = {
  records: LogRecord<Body>[];
  /** Offset to read from next; commit this to acknowledge the page. */
  nextOffset: number;
  /** Records appended beyond this page. */
  lag: number;
};

export type LogReadOptions = {
  from: number;
  limit?: number;
  /**
   * Payload bytes the page may hold, counted as `retention.maxBytes` counts
   * them. The page stops before the record that would exceed it, but always
   * holds at least one record when any is available.
   */
  maxBytes?: number;
};

export type LogLeaseReadOptions = Pick<LogReadOptions, 'maxBytes'>;

/** One contiguous run of records leaving the object, oldest first. */
export type LogSegment<Body = unknown> = {
  /**
   * The log always supplies its channel. Optional for legacy callers that
   * construct segments themselves; omitted means `default`. Shared external
   * storage must include the channel in the location it writes to.
   */
  channel?: string;
  firstOffset: number;
  lastOffset: number;
  records: LogRecord<Body>[];
};

/**
 * Somewhere records live once they leave the object, usually R2. `write`
 * returns a locator the log stores, and `read` hands the segment back so a
 * lagging consumer can keep reading flushed offsets. Returning undefined from
 * `read` means the segment is gone for good, which surfaces as truncation.
 */
export type LogColdStorage<Body = unknown> = {
  write(segment: LogSegment<Body>): Promise<string>;
  read(locator: string): Promise<LogRecord<Body>[] | undefined>;
};

/** A claimed range of offsets, held until acked, nacked, or expired. */
export type LogLease<Body = unknown> = {
  /** Identifies this delivery. A redelivery of the same range gets a new one. */
  batchId: string;
  consumer: string;
  records: LogRecord<Body>[];
  firstOffset: number;
  lastOffset: number;
  /** One-based delivery attempt for this range. */
  attempt: number;
  expiresAt: number;
};

export type LogLeaseOptions = {
  /** Ranges one consumer may hold at once. Defaults to 1. */
  maxParallelism?: number;
  /** How long a claim is held before another worker may take it. */
  leaseMs?: number;
  /**
   * Attempts before a range is skipped instead of redelivered forever. Only
   * honoured together with `onPoison`: without somewhere to send the records,
   * blocking the consumer beats silently dropping them.
   */
  maxAttempts?: number;
  onPoison?: (lease: LogLease) => Promise<void>;
};

export type LogRetention = {
  maxAgeMs?: number;
  maxRecords?: number;
  /**
   * Payload bytes held in the object. Reaching it flushes the oldest records
   * to cold storage, or deletes them when no cold storage is configured.
   */
  maxBytes?: number;
};

export type DurabilityLogConfig<Body = unknown> = SchedulerAttachment & {
  /**
   * Partitions records, offsets, cursors, cold segments, and leases, so
   * several logs share one object without seeing each other. Defaults to
   * `default`; one instance per channel may attach to a scheduler.
   */
  channel?: string;
  /** Without retention the log grows until the object's storage limit. */
  retention?: LogRetention;
  cold?: LogColdStorage<Body>;
  /** Enables `lease`/`ack`/`nack`; plain `read`/`commit` needs no leases. */
  leases?: LogLeaseOptions;
  routing?: RoutingLoad;
  maxBatchSize?: number;
};

/**
 * A single object holds a hot window, not an unbounded log, so the byte
 * budget is capped well below the platform's per-object limit.
 */
export const maxLogBytes = 1_073_741_824;

export class DurabilityLog<Body = unknown> {
  readonly #engine: Engine;
  readonly #channel: string;
  readonly #routing: RoutingLoad;
  readonly #retention: LogRetention | undefined;
  readonly #cold: LogColdStorage<Body> | undefined;
  readonly #leases: LogLeaseOptions | undefined;
  #maxParallelism = 1;
  #leaseMs = 30_000;
  readonly #maxBatchSize: number;
  readonly #encoder = new TextEncoder();

  constructor(config: DurabilityLogConfig<Body>) {
    this.#channel = assertChannel(
      'DurabilityLog',
      config.channel ?? defaultChannel
    );
    assertUnicode(this.#channel);
    this.#maxBatchSize = config.maxBatchSize ?? 100;
    assertPositiveInteger('maxBatchSize', this.#maxBatchSize);

    if (config.retention?.maxAgeMs !== undefined) {
      assertPositiveInteger('retention.maxAgeMs', config.retention.maxAgeMs);
    }

    if (config.retention?.maxRecords !== undefined) {
      assertPositiveInteger(
        'retention.maxRecords',
        config.retention.maxRecords
      );
    }

    if (config.retention?.maxBytes !== undefined) {
      assertPositiveInteger('retention.maxBytes', config.retention.maxBytes);

      if (config.retention.maxBytes > maxLogBytes) {
        throw new RangeError(
          `retention.maxBytes must not exceed ${maxLogBytes} bytes`
        );
      }
    }

    this.#routing = config.routing ?? new RoutingLoad();
    this.#retention = config.retention;
    this.#cold = config.cold;
    this.#leases = config.leases;

    if (this.#leases) {
      this.#maxParallelism = this.#leases.maxParallelism ?? 1;
      assertPositiveInteger('leases.maxParallelism', this.#maxParallelism);
      this.#leaseMs = this.#leases.leaseMs ?? 30_000;
      assertPositiveInteger('leases.leaseMs', this.#leaseMs);

      if (this.#leases.maxAttempts !== undefined) {
        assertPositiveInteger('leases.maxAttempts', this.#leases.maxAttempts);
      }
    }

    this.#engine = engineFor(config);
    this.#engine.migrateSchema('log', durabilityLogMigrations);

    if (this.#leases) {
      this.#engine.migrateSchema('logLeases', durabilityLogLeaseMigrations);
    }

    this.#engine.claimChannel(
      'durability_log_records',
      this.#channel,
      'DurabilityLog'
    );
  }

  static migrate(
    context: Pick<DurableObjectState, 'storage'>,
    target?: string | null
  ) {
    return migrateCapability(
      context.storage,
      'log',
      durabilityLogMigrations,
      target
    );
  }

  /**
   * Appends the batch atomically. Definite input rejections return
   * success:false; storage and commit uncertainty throws, so a caller never
   * reads a transport failure as a definite rejection.
   */
  async append(
    records: LogAppendInput<Body> | LogAppendInput<Body>[]
  ): Promise<EnqueueResult<number[]>> {
    const finish = this.#routing.begin('inbound');

    try {
      const inputs = Array.isArray(records) ? records : [records];
      let rows: LogAppendRow[];

      try {
        if (inputs.length === 0) {
          throw new LogAppendError('Append requires at least one record');
        }

        if (inputs.length > this.#maxBatchSize) {
          throw new LogAppendError(
            `Append of ${inputs.length} records exceeds maxBatchSize ${this.#maxBatchSize}`
          );
        }

        rows = inputs.map((input) => {
          if (input.deduplicationKey === '') {
            throw new LogAppendError(
              'Append deduplication keys must be non-empty'
            );
          }

          const key = input.deduplicationKey ?? crypto.randomUUID();
          assertUnicode(key);

          const payload = serialize(input.body);
          const bytes = utf8Bytes(this.#encoder, payload);

          return {
            dedup_key: key,
            parts: splitPayload(this.#encoder, payload, bytes),
            bytes,
          };
        });
      } catch (error) {
        if (!(error instanceof LogAppendError)) {
          throw error;
        }

        return {
          success: false,
          error: serializeError(error),
          load: await this.load(),
        };
      }

      const appendedAt = Date.now();

      const offsets = this.#engine.transactionSync((sql) =>
        appendRecords(sql, this.#channel, rows, appendedAt)
      );

      return { success: true, value: offsets, load: await this.load() };
    } finally {
      finish();
    }
  }

  async read(options: LogReadOptions): Promise<LogPage<Body>> {
    const limit = options.limit ?? this.#maxBatchSize;
    assertPositiveInteger('limit', limit);
    assertByteBudget(options.maxBytes);

    if (!Number.isInteger(options.from) || options.from < 0) {
      throw new LogAppendError('Read offset must be a non-negative integer');
    }

    const bounds = readBounds(this.#engine.sql, this.#channel, options.from);

    if (options.from < bounds.oldestOffset) {
      throw new LogTruncatedError(options.from, bounds.oldestOffset);
    }

    const capped = Math.min(limit, this.#maxBatchSize);

    const records = await this.#readFrom(
      options.from,
      capped,
      bounds,
      options.maxBytes
    );

    const nextOffset =
      records.length === 0
        ? Math.max(options.from, bounds.nextOffset)
        : records[records.length - 1]!.offset + 1;

    return {
      records,
      nextOffset,
      lag: Math.max(0, bounds.nextOffset - nextOffset),
    };
  }

  /**
   * Cold reads cost a round trip to external storage and open input gates, so
   * they serve only consumers that fell behind the hot window.
   */
  async #rehydrate(
    from: number,
    limit: number,
    maxBytes?: number
  ): Promise<LogRecord<Body>[]> {
    const segment = findSegment(this.#engine.sql, this.#channel, from);

    const records = segment
      ? await this.#cold?.read(segment.locator)
      : undefined;

    const page = records
      ?.filter((record) => record.offset >= from)
      .sort((left, right) => left.offset - right.offset)
      .slice(0, limit);

    if (
      !segment ||
      !page ||
      page.length !== Math.min(limit, segment.last_offset - from + 1) ||
      page.some((record, index) => record.offset !== from + index)
    ) {
      const after = segment ? segment.last_offset + 1 : from;
      const bounds = readBounds(this.#engine.sql, this.#channel, after);
      throw new LogTruncatedError(from, Math.max(after, bounds.oldestOffset));
    }

    if (maxBytes === undefined) {
      return page;
    }

    // Segments hold records rather than stored rows, so their size is measured the way append measured it.
    return takeWithinBytesIncludingFirst(
      page,
      (record) => utf8Bytes(this.#encoder, serialize(record.body)),
      maxBytes
    );
  }

  #record(row: LogRecordRow): LogRecord<Body> {
    return {
      offset: row.offset,
      deduplicationKey: row.dedup_key,
      // SAFETY: append is the only writer of this channel's payloads, each
      // serialized from a Body.
      body: deserialize(row.payload) as Body,
      appendedAt: row.appended_at,
    };
  }

  /** The retained window. `oldestOffset` equals `nextOffset` when empty. */
  async bounds(): Promise<LogBounds> {
    return readBounds(this.#engine.sql, this.#channel);
  }

  /** Undefined until the consumer commits, so callers choose their own start. */
  async cursor(consumer: string): Promise<number | undefined> {
    assertUnicode(consumer);

    return readCursor(this.#engine.sql, this.#channel, consumer);
  }

  /** Records progress. Regressions are ignored, so a late commit cannot rewind. */
  async commit(consumer: string, offset: number): Promise<void> {
    assertUnicode(consumer);

    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new LogAppendError(
        'Commit offset must be a non-negative safe integer'
      );
    }

    commitCursor(this.#engine.sql, this.#channel, consumer, offset, Date.now());
  }

  async cursors(): Promise<Record<string, number>> {
    return Object.fromEntries(
      readCursors(this.#engine.sql, this.#channel).map((row) => [
        row.consumer,
        row.offset,
      ])
    );
  }

  /**
   * Enforces retention on the oldest records: with cold storage they are
   * flushed and stay readable through rehydration, without it they are
   * deleted. A cold write failure propagates with the records still in the
   * object, so configured storage cannot be skipped.
   *
   * Retention ignores cursors, as a log should: a consumer slower than
   * everything readable learns through `LogTruncatedError`.
   */
  async trim(): Promise<number> {
    if (!this.#retention) {
      return 0;
    }

    const { maxAgeMs } = this.#retention;
    // Taken once: a cutoff that moved with each cold write would keep one
    // call flushing the records appended while it ran.
    const cutoff = maxAgeMs === undefined ? undefined : Date.now() - maxAgeMs;

    if (!this.#cold) {
      return this.#deleteExpired(this.#retention, cutoff);
    }

    return this.#flushExpired(this.#retention, cutoff, this.#cold);
  }

  #deleteExpired(retention: LogRetention, cutoff: number | undefined): number {
    let removed = 0;

    for (;;) {
      const oldest = listOldestRecordMetadata(
        this.#engine.sql,
        this.#channel,
        this.#maxBatchSize
      );

      const expiring = this.#expiring(retention, cutoff, oldest);
      const last = expiring[expiring.length - 1];

      if (!last) {
        return removed;
      }

      const deleted = this.#engine.transactionSync((sql) =>
        trimThrough(sql, this.#channel, last.offset + 1, expiring.length)
      );

      removed += deleted;

      if (deleted < expiring.length) {
        return removed;
      }
    }
  }

  /**
   * Each flush records its range before the cold write, then indexes the
   * segment, deletes the records, and clears the range in one transaction. A
   * retried write for a first offset therefore carries the same records,
   * whether the earlier write failed, lost its response, or the object
   * restarted, and however many records were appended meanwhile.
   */
  async #flushExpired(
    retention: LogRetention,
    cutoff: number | undefined,
    cold: LogColdStorage<Body>
  ): Promise<number> {
    let removed = 0;

    for (;;) {
      const sql = this.#engine.sql;

      const oldest = listOldestRecordMetadata(
        sql,
        this.#channel,
        this.#maxBatchSize
      );

      const [hot] = oldest;

      if (!hot) {
        return removed;
      }

      const hotOffset = hot.offset;
      const flushed = findSegment(sql, this.#channel, hotOffset);

      if (flushed) {
        // Earlier versions indexed a segment outside the transaction that
        // deleted its records, so a crash in between left both. The records
        // are readable from cold storage; only the deletion is left.
        removed += this.#engine.transactionSync((transaction) =>
          trimThrough(
            transaction,
            this.#channel,
            flushed.last_offset + 1,
            flushed.last_offset - hotOffset + 1
          )
        );
        continue;
      }

      const pending = readPendingFlush(sql, this.#channel);

      // A pending range that no longer starts at the oldest record lost its
      // records to a trim while cold storage was not configured.
      const flush =
        pending?.first_offset === hotOffset
          ? pending
          : this.#recordNextFlush(retention, cutoff, oldest, hotOffset);

      if (!flush) {
        return removed;
      }

      const count = flush.last_offset - flush.first_offset + 1;
      const rows = readRecords(sql, this.#channel, flush.first_offset, count);

      // eslint-disable-next-line no-await-in-loop
      const locator = await cold.write({
        channel: this.#channel,
        firstOffset: flush.first_offset,
        lastOffset: flush.last_offset,
        records: rows.map((row) => this.#record(row)),
      });

      if (!isNonEmptyString(locator)) {
        throw new TypeError('Cold storage must return a non-empty locator');
      }

      const deleted = this.#engine.transactionSync((transaction) => {
        const current = readPendingFlush(transaction, this.#channel);

        const finishedByAnotherTrim =
          current === undefined ||
          current.first_offset !== flush.first_offset ||
          current.last_offset !== flush.last_offset;

        // The overlapping call continues past this range, so this one stops.
        if (finishedByAnotherTrim) {
          return 0;
        }

        insertSegment(transaction, this.#channel, {
          first_offset: flush.first_offset,
          last_offset: flush.last_offset,
          locator,
          bytes: rows.reduce((total, row) => total + row.bytes, 0),
          flushed_at: Date.now(),
        });
        clearPendingFlush(transaction, this.#channel);

        return trimThrough(
          transaction,
          this.#channel,
          flush.last_offset + 1,
          count
        );
      });

      removed += deleted;

      if (deleted < count) {
        return removed;
      }
    }
  }

  #recordNextFlush(
    retention: LogRetention,
    cutoff: number | undefined,
    oldest: readonly LogRecordMetadata[],
    hotOffset: number
  ): PendingFlushRow | undefined {
    const batch = takeWithinBytesIncludingFirst(
      this.#expiring(retention, cutoff, oldest),
      (row) => row.bytes,
      maxSegmentPayloadBytes
    );

    const last = batch[batch.length - 1];

    if (!last) {
      return undefined;
    }

    const flush = { first_offset: hotOffset, last_offset: last.offset };
    setPendingFlush(this.#engine.sql, this.#channel, flush);

    return flush;
  }

  #expiring(
    retention: LogRetention,
    cutoff: number | undefined,
    oldest: readonly LogRecordMetadata[]
  ): LogRecordMetadata[] {
    const { maxRecords, maxBytes } = retention;

    const excess =
      maxRecords === undefined
        ? 0
        : Math.max(
            0,
            countRecords(this.#engine.sql, this.#channel) - maxRecords
          );

    const heldBytes =
      maxBytes === undefined ? 0 : totalBytes(this.#engine.sql, this.#channel);

    let overBytes = Math.max(0, heldBytes - (maxBytes ?? 0));

    return takeWhile(oldest, (row, index) => {
      const reclaiming = overBytes > 0;
      overBytes -= row.bytes;

      return (
        index < excess ||
        reclaiming ||
        (cutoff !== undefined && row.appended_at < cutoff)
      );
    });
  }

  /**
   * Deletes the records below `offset` that the object still holds, oldest
   * first and at most `limit` of them, and returns how many. They are not
   * handed to cold storage.
   *
   * Retention removes records by age and size, whoever has read them. This is
   * for a caller that knows no consumer will read below `offset` again and
   * does not want to hold those records until retention reaches them. The
   * log does not check cursors: a read below the new floor truncates, and the
   * deduplication keys of the deleted records are free again.
   */
  async discardBefore(
    offset: number,
    limit = this.#maxBatchSize
  ): Promise<number> {
    if (!Number.isInteger(offset) || offset < 0) {
      throw new LogAppendError('Offset must be a non-negative integer');
    }

    assertPositiveInteger('limit', limit);

    return this.#engine.transactionSync((sql) =>
      discardBelow(sql, this.#channel, offset, limit)
    );
  }

  /**
   * Forgets flushed segments below an offset, matching whatever lifecycle rule
   * expires them externally. Reads below the new floor then truncate.
   */
  async forgetColdBefore(offset: number): Promise<number> {
    if (!Number.isInteger(offset) || offset < 0) {
      throw new LogAppendError('Offset must be a non-negative integer');
    }

    return this.#engine.sql
      .exec(
        `DELETE FROM durability_log_segments
         WHERE channel = ? AND last_offset < ?
         RETURNING first_offset`,
        this.#channel,
        offset
      )
      .toArray().length;
  }

  async lease(
    consumer: string,
    limit?: number,
    options: LogLeaseReadOptions = {}
  ): Promise<LogLease<Body> | undefined> {
    const leases = this.#requireLeases();
    const size = Math.min(limit ?? this.#maxBatchSize, this.#maxBatchSize);
    const { maxBytes } = options;
    assertPositiveInteger('limit', size);
    assertByteBudget(maxBytes);

    assertConsumer(consumer);
    assertUnicode(consumer);
    const sql = this.#engine.sql;

    // Bound retries if other pollers keep changing the selection during reads.
    for (let attempt = 0; attempt <= this.#maxParallelism; attempt += 1) {
      const now = Date.now();

      if (this.#atCapacity(sql, consumer, now)) {
        return undefined;
      }

      const candidate = findClaimable(sql, this.#channel, consumer, now);

      if (candidate) {
        return this.#claimRedelivery(leases, consumer, candidate, now);
      }

      const committed = readCursor(sql, this.#channel, consumer);
      const allocated = readAllocation(sql, this.#channel, consumer);
      const start = Math.max(committed ?? 0, allocated ?? 0);
      const bounds = readBounds(sql, this.#channel, start);
      const from = Math.max(bounds.oldestOffset, start);
      const coldRead = from < bounds.hotOffset && from < bounds.nextOffset;

      const records = coldRead
        ? // eslint-disable-next-line no-await-in-loop
          await this.#rehydrate(from, size, maxBytes)
        : readRecords(sql, this.#channel, from, size, maxBytes).map((row) =>
            this.#record(row)
          );

      if (records.length === 0) {
        return undefined;
      }

      const first = records[0]!.offset;
      const last = records[records.length - 1]!.offset;
      const batchId = crypto.randomUUID();
      const claimedAt = coldRead ? Date.now() : now;
      const expiresAt = claimedAt + this.#leaseMs;

      const claimed = this.#engine.transactionSync((transaction) => {
        if (coldRead) {
          const changed =
            readAllocation(transaction, this.#channel, consumer) !==
              allocated ||
            readCursor(transaction, this.#channel, consumer) !== committed ||
            this.#atCapacity(transaction, consumer, claimedAt);

          if (changed) {
            return false;
          }
        }

        insertLease(transaction, this.#channel, {
          batch_id: batchId,
          consumer,
          first_offset: first,
          last_offset: last,
          state: 'active',
          attempt: 1,
          expires_at: expiresAt,
          created_at: claimedAt,
        });
        setAllocation(transaction, this.#channel, consumer, last + 1);

        return true;
      });

      if (claimed) {
        return {
          batchId,
          consumer,
          records,
          firstOffset: first,
          lastOffset: last,
          attempt: 1,
          expiresAt,
        };
      }
    }

    return undefined;
  }

  #atCapacity(sql: SqlStorage, consumer: string, now: number): boolean {
    const held = v.parse(
      countRowSchema,
      sql
        .exec(
          `SELECT COUNT(*) AS count FROM durability_log_leases
           WHERE channel = ?
             AND consumer = ?
             AND state = 'active' AND expires_at > ?`,
          this.#channel,
          consumer,
          now
        )
        .toArray()[0]
    );

    return held.count >= this.#maxParallelism;
  }

  async #claimRedelivery(
    leases: LogLeaseOptions,
    consumer: string,
    candidate: LogLeaseRow,
    now: number
  ): Promise<LogLease<Body> | undefined> {
    const sql = this.#engine.sql;
    const bounds = readBounds(sql, this.#channel, candidate.first_offset);
    const expected = candidate.last_offset - candidate.first_offset + 1;

    const hotRange =
      candidate.first_offset >= bounds.hotOffset &&
      candidate.last_offset < bounds.nextOffset;

    const records = hotRange
      ? readRecords(sql, this.#channel, candidate.first_offset, expected).map(
          (row) => this.#record(row)
        )
      : [];

    const first = records[0];
    const last = records[expected - 1];

    const complete =
      records.length === expected &&
      first !== undefined &&
      last !== undefined &&
      first.offset === candidate.first_offset &&
      last.offset === candidate.last_offset;

    if (complete) {
      const batchId = crypto.randomUUID();
      const expiresAt = now + this.#leaseMs;

      const [claimed] = sql
        .exec(
          `UPDATE durability_log_leases
           SET batch_id = ?1, state = 'active', attempt = attempt + 1,
               expires_at = ?2
           WHERE channel = ?3 AND batch_id = ?4
           RETURNING attempt`,
          batchId,
          expiresAt,
          this.#channel,
          candidate.batch_id
        )
        .toArray();

      return this.#deliverOrPoison(
        leases,
        consumer,
        candidate,
        batchId,
        records,
        claimed?.['attempt'],
        expiresAt
      );
    }

    const reclaimed = claimExpired(
      sql,
      this.#channel,
      consumer,
      now,
      crypto.randomUUID(),
      now + this.#leaseMs
    );

    if (!reclaimed) {
      return undefined;
    }

    return this.#redeliver(leases, consumer, reclaimed);
  }

  async #redeliver(
    leases: LogLeaseOptions,
    consumer: string,
    reclaimed: LogLeaseRow
  ): Promise<LogLease<Body> | undefined> {
    const sql = this.#engine.sql;
    let records: LogRecord<Body>[] | LogTruncatedError;

    try {
      records = await this.#readLeasedRange(reclaimed);
    } catch (error) {
      const released = settleLease(
        sql,
        this.#channel,
        consumer,
        reclaimed.batch_id,
        'pending',
        0
      );

      if (!released) {
        return undefined;
      }

      throw error;
    }

    if (records instanceof LogTruncatedError) {
      if (this.#dropTrimmed(reclaimed, records)) {
        throw records;
      }

      return undefined;
    }

    // Reading can outlive the claim. Only the current holder may count a
    // delivery, and time spent fetching records is not processing time.
    const now = Date.now();

    if (reclaimed.expires_at <= now && this.#atCapacity(sql, consumer, now)) {
      return undefined;
    }

    const expiresAt = now + this.#leaseMs;

    const [renewed] = sql
      .exec(
        `UPDATE durability_log_leases
         SET attempt = attempt + 1, expires_at = ?
         WHERE channel = ? AND batch_id = ? AND state = 'active'
         RETURNING attempt`,
        expiresAt,
        this.#channel,
        reclaimed.batch_id
      )
      .toArray();

    return this.#deliverOrPoison(
      leases,
      consumer,
      reclaimed,
      reclaimed.batch_id,
      records,
      renewed?.['attempt'],
      expiresAt
    );
  }

  async #deliverOrPoison(
    leases: LogLeaseOptions,
    consumer: string,
    row: LogLeaseRow,
    batchId: string,
    records: LogRecord<Body>[],
    attempt: unknown,
    expiresAt: number
  ): Promise<LogLease<Body> | undefined> {
    if (attempt === undefined) {
      return undefined;
    }

    const lease: LogLease<Body> = {
      batchId,
      consumer,
      records,
      firstOffset: row.first_offset,
      lastOffset: row.last_offset,
      attempt: v.parse(logLeaseRowSchema.entries.attempt, attempt),
      expiresAt,
    };

    const onPoison = leases.onPoison;

    const poisoned =
      leases.maxAttempts !== undefined &&
      onPoison !== undefined &&
      lease.attempt > leases.maxAttempts;

    if (!poisoned) {
      return lease;
    }

    // Terminal intent is durable before the callback runs, so a failing
    // handler cannot resurrect a range that already exhausted its attempts.
    // A skipped range counts as settled, so the cursor moves past it as for an ack.
    this.#engine.transactionSync(() => {
      this.#settle(consumer, lease.batchId, 'skipped');
      this.#advanceCursorPastSettledAndDiscardedRanges(consumer);
    });

    try {
      await onPoison(lease);
    } catch (error) {
      reportFailure(
        'durability.log.poison_handler.failed',
        { channel: this.#channel, consumer },
        error
      );
    }

    return undefined;
  }

  /**
   * Accepts a leased range and advances the cursor over every settled range
   * that forms an unbroken run from it, so parallel consumers commit without
   * skipping offsets another worker is still holding.
   */
  async ack(consumer: string, batchId: string): Promise<void> {
    this.#requireLeases();
    this.#engine.transactionSync(() => {
      this.#settle(consumer, batchId, 'acked');
      this.#advanceCursorPastSettledAndDiscardedRanges(consumer);
    });
  }

  /** Returns a leased range for redelivery under a fresh batch id. */
  async nack(consumer: string, batchId: string): Promise<void> {
    this.#requireLeases();
    this.#settle(consumer, batchId, 'pending');
  }

  async leases(consumer: string): Promise<LogLeaseRow[]> {
    this.#requireLeases();
    assertUnicode(consumer);

    return v.parse(
      v.array(logLeaseRowSchema),
      this.#engine.sql
        .exec(
          `SELECT * FROM durability_log_leases
           WHERE channel = ? AND consumer = ?
           ORDER BY first_offset ASC`,
          this.#channel,
          consumer
        )
        .toArray()
    );
  }

  #settle(
    consumer: string,
    batchId: string,
    state: 'acked' | 'pending' | 'skipped'
  ): void {
    assertUnicode(consumer);

    // Pending ranges are immediately claimable, so their expiry is in the past.
    const settled = settleLease(
      this.#engine.sql,
      this.#channel,
      consumer,
      batchId,
      state,
      state === 'pending' ? 0 : Date.now()
    );

    if (settled) {
      return;
    }

    throw new LogLeaseError(batchId);
  }

  #dropTrimmed(lease: LogLeaseRow, gap: LogTruncatedError): boolean {
    return this.#engine.transactionSync((sql) => {
      const removed = sql
        .exec(
          `DELETE FROM durability_log_leases
           WHERE channel = ? AND batch_id = ? AND state = 'active'
           RETURNING batch_id`,
          this.#channel,
          lease.batch_id
        )
        .toArray();

      if (removed.length === 0) {
        return false;
      }

      const ranges = retainedRanges(
        lease,
        gap.requestedOffset,
        gap.oldestOffset
      );

      for (const range of ranges) {
        insertLease(sql, this.#channel, {
          ...lease,
          ...range,
          batch_id: crypto.randomUUID(),
          state: 'pending',
          expires_at: 0,
        });
      }

      this.#advanceCursorPastSettledAndDiscardedRanges(lease.consumer);

      return true;
    });
  }

  #advanceCursorPastSettledAndDiscardedRanges(consumer: string): void {
    const sql = this.#engine.sql;

    // Offsets below the retained window are gone for everyone; a cursor
    // stranded there could never meet the ranges leased after them.
    const from = Math.max(
      readCursor(sql, this.#channel, consumer) ?? 0,
      readBounds(sql, this.#channel).oldestOffset
    );

    let cursor = from;

    // Ranges settled while an earlier one was outstanding wait behind it; when
    // it settles the cursor must pass all of them, however many pages that is.
    for (let page = true; page; ) {
      const candidates = leasesFrom(
        sql,
        this.#channel,
        consumer,
        cursor,
        this.#maxBatchSize
      );

      page = candidates.length === this.#maxBatchSize;

      for (const row of candidates) {
        if (row.first_offset > cursor) {
          const bounds = readBounds(sql, this.#channel, cursor);
          cursor = Math.max(cursor, bounds.oldestOffset);
        }

        const contiguous = row.first_offset <= cursor;
        const done = row.state === 'acked' || row.state === 'skipped';

        if (!contiguous || !done) {
          page = false;
          break;
        }

        cursor = Math.max(cursor, row.last_offset + 1);
      }
    }

    if (cursor > from) {
      commitCursor(sql, this.#channel, consumer, cursor, Date.now());
    }

    // A consumer's ranges never overlap and the walk stopped at the first gap
    // or unsettled range, so every settled range past that ends beyond the
    // cursor and stays.
    deleteSettledBefore(sql, this.#channel, consumer, cursor);
  }

  async #readLeasedRange(
    lease: LogLeaseRow
  ): Promise<LogRecord<Body>[] | LogTruncatedError> {
    const records: LogRecord<Body>[] = [];
    let from = lease.first_offset;

    while (from <= lease.last_offset) {
      // The next page may have moved to cold storage during the previous read.
      const bounds = readBounds(this.#engine.sql, this.#channel, from);

      if (from < bounds.oldestOffset) {
        // Only a gap in the local index justifies dropping offsets. A failed
        // external read throws instead and leaves the entire range retryable.
        return new LogTruncatedError(from, bounds.oldestOffset);
      }

      const remaining = lease.last_offset - from + 1;
      // eslint-disable-next-line no-await-in-loop
      const page = await this.#readFrom(from, remaining, bounds);

      if (page.length === 0 || page[0]!.offset !== from) {
        throw new LogTruncatedError(from, bounds.hotOffset);
      }

      records.push(...page);
      from += page.length;
    }

    return records;
  }

  async #readFrom(
    from: number,
    limit: number,
    bounds: LogBounds,
    maxBytes?: number
  ): Promise<LogRecord<Body>[]> {
    if (from < bounds.hotOffset && from < bounds.nextOffset) {
      return this.#rehydrate(from, limit, maxBytes);
    }

    return readRecords(
      this.#engine.sql,
      this.#channel,
      from,
      limit,
      maxBytes
    ).map((row) => this.#record(row));
  }

  #requireLeases(): LogLeaseOptions {
    if (!this.#leases) {
      throw new TypeError('Leases require the leases option');
    }

    return this.#leases;
  }

  /**
   * Backlog is the furthest-behind committed cursor, so routing can weigh
   * partitions by consumer lag. Without cursors there is no backlog to report.
   */
  async load(): Promise<LoadSnapshot> {
    const bounds = readBounds(this.#engine.sql, this.#channel);

    const slowest = readCursors(this.#engine.sql, this.#channel).reduce<
      number | undefined
    >(
      (lowest, row) =>
        lowest === undefined ? row.offset : Math.min(lowest, row.offset),
      undefined
    );

    return this.#routing.snapshot(
      slowest === undefined ? 0 : Math.max(0, bounds.nextOffset - slowest)
    );
  }
}

traceMethods(DurabilityLog.prototype, 'DurabilityLog');

// SQLite text bindings cannot round-trip lone UTF-16 surrogates.
const assertUnicode = (key: string): void => {
  if (/[\uD800-\uDFFF]/u.test(key)) {
    throw new LogAppendError('Log identifiers must be well-formed Unicode');
  }
};

const assertConsumer = (consumer: string): void => {
  if (!isNonEmptyString(consumer)) {
    throw new LogAppendError('Consumer must be a non-empty string');
  }
};

const utf8Bytes = (encoder: TextEncoder, text: string): number =>
  encoder.encode(text).byteLength;

const assertByteBudget = (maxBytes: number | undefined): void => {
  if (maxBytes !== undefined) {
    assertPositiveInteger('maxBytes', maxBytes);
  }
};

const takeWithinBytesIncludingFirst = <T>(
  items: readonly T[],
  bytesOf: (item: T) => number,
  maxBytes: number
): T[] => {
  let total = 0;

  return takeWhile(items, (item, index) => {
    total += bytesOf(item);

    return index === 0 || total <= maxBytes;
  });
};

const takeWhile = <T>(
  items: readonly T[],
  predicate: (item: T, index: number) => boolean
): T[] => {
  const taken: T[] = [];

  for (const [index, item] of items.entries()) {
    if (!predicate(item, index)) {
      break;
    }

    taken.push(item);
  }

  return taken;
};
