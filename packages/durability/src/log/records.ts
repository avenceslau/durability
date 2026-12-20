import * as v from 'valibot';
import { LogAppendError } from './errors.js';
import type { LogBounds } from './types.js';

// SQLite text bindings cannot round-trip lone UTF-16 surrogates.
export const assertUnicode = (key: string): void => {
  if (/[\uD800-\uDFFF]/u.test(key)) {
    throw new LogAppendError('Log identifiers must be well-formed Unicode');
  }
};

export const logRecordRowSchema = v.object({
  offset: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  dedup_key: v.string(),
  payload: v.string(),
  parts: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  bytes: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  appended_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

export type LogRecordRow = v.InferOutput<typeof logRecordRowSchema>;

const partRowSchema = v.object({
  data: v.string(),
});

/**
 * UTF-8 bytes of payload per row. A larger payload is split across the record
 * row and `durability_log_parts`: a Durable Object refuses a string of 2 MB or
 * more.
 */
const logPartBytes = 1024 * 1024;

/**
 * Splits a payload into pieces of at most `logPartBytes` of UTF-8 each.
 * `encodeInto` stops before a character that does not fit, so a surrogate
 * pair is never split.
 */
export const splitPayload = (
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

export type LogAppendRow = {
  dedup_key: string;
  parts: string[];
  bytes: number;
};

const offsetRowSchema = v.pick(logRecordRowSchema, ['offset']);

const seqRowSchema = v.object({
  seq: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

const boundsRowSchema = v.object({
  hot: v.nullable(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
  cold: v.nullable(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
  next_offset: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

/**
 * Inserts the batch and returns each record's offset in input order. A record
 * whose deduplication key is already present keeps its original offset and
 * consumes no new one, so a repeated append is idempotent while that record is
 * still held in the object. Runs inside the caller's transaction.
 */
export const appendRecords = (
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

export const readRecords = (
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
export const readBounds = (
  sql: SqlStorage,
  channel: string,
  from = 0
): LogBounds => {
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

export const utf8Bytes = (encoder: TextEncoder, text: string): number =>
  encoder.encode(text).byteLength;

export const takeWithinBytesIncludingFirst = <T>(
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

export const takeWhile = <T>(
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
