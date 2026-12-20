import * as v from 'valibot';

const logCursorRowSchema = v.object({
  consumer: v.string(),
  offset: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  committed_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

const offsetRowSchema = v.pick(logCursorRowSchema, ['offset']);

const allocationRowSchema = v.object({
  allocated_offset: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

export const readCursors = (sql: SqlStorage, channel: string) =>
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

export const readCursor = (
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
export const commitCursor = (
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
export const readAllocation = (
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

export const setAllocation = (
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
