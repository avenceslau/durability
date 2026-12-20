import * as v from 'valibot';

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

const countRowSchema = v.object({
  count: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

export const insertLease = (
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

export const findClaimable = (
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

export const claimHotLease = (
  sql: SqlStorage,
  channel: string,
  previousId: string,
  batchId: string,
  expiresAt: number
): number | undefined => {
  const [claimed] = sql
    .exec(
      `UPDATE durability_log_leases
       SET batch_id = ?1, state = 'active', attempt = attempt + 1,
           expires_at = ?2
       WHERE channel = ?3 AND batch_id = ?4
       RETURNING attempt`,
      batchId,
      expiresAt,
      channel,
      previousId
    )
    .toArray();

  return claimed
    ? v.parse(logLeaseRowSchema.entries.attempt, claimed['attempt'])
    : undefined;
};

/**
 * Oldest range owed redelivery: explicitly nacked, or held past its expiry.
 * Claiming rewrites its `batch_id`, fencing the previous holder.
 */
export const claimExpired = (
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

export const settleLease = (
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
export const leasesFrom = (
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
export const deleteSettledBefore = (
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

export const countActiveLeases = (
  sql: SqlStorage,
  channel: string,
  consumer: string,
  now: number
): number =>
  v.parse(
    countRowSchema,
    sql
      .exec(
        `SELECT COUNT(*) AS count FROM durability_log_leases
           WHERE channel = ?
             AND consumer = ?
             AND state = 'active' AND expires_at > ?`,
        channel,
        consumer,
        now
      )
      .toArray()[0]
  ).count;

export const renewLease = (
  sql: SqlStorage,
  channel: string,
  batchId: string,
  expiresAt: number
): number | undefined => {
  const [renewed] = sql
    .exec(
      `UPDATE durability_log_leases
         SET attempt = attempt + 1, expires_at = ?
         WHERE channel = ? AND batch_id = ? AND state = 'active'
         RETURNING attempt`,
      expiresAt,
      channel,
      batchId
    )
    .toArray();

  return renewed
    ? v.parse(logLeaseRowSchema.entries.attempt, renewed['attempt'])
    : undefined;
};

export const deleteActiveLease = (
  sql: SqlStorage,
  channel: string,
  batchId: string
): boolean =>
  sql
    .exec(
      `DELETE FROM durability_log_leases
           WHERE channel = ? AND batch_id = ? AND state = 'active'
           RETURNING batch_id`,
      channel,
      batchId
    )
    .toArray().length > 0;

export const listLeases = (
  sql: SqlStorage,
  channel: string,
  consumer: string
): LogLeaseRow[] =>
  v.parse(
    v.array(logLeaseRowSchema),
    sql
      .exec(
        `SELECT * FROM durability_log_leases
           WHERE channel = ? AND consumer = ?
           ORDER BY first_offset ASC`,
        channel,
        consumer
      )
      .toArray()
  );
