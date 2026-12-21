import * as v from 'valibot';

const nonNegativeInteger = v.pipe(v.number(), v.safeInteger(), v.minValue(0));

const machineRowSchema = v.object({
  revision: nonNegativeInteger,
  start_id: v.string(),
  transition_index: nonNegativeInteger,
  snapshot: v.string(),
});

export type MachineRow = v.InferOutput<typeof machineRowSchema>;

const timerRowSchema = v.object({
  machine: v.string(),
  source: v.string(),
  timer: v.string(),
  occurrence: v.nullable(nonNegativeInteger),
  due_at: nonNegativeInteger,
});

export type TimerRow = v.InferOutput<typeof timerRowSchema>;

const revisionRowSchema = v.object({ revision: nonNegativeInteger });
const keyRowSchema = v.object({ key: v.string() });
const timeRowSchema = v.object({ at: v.nullable(nonNegativeInteger) });
const sequenceRowSchema = v.object({ sequence: nonNegativeInteger });

const keysOf = (cursor: SqlStorageCursor<Record<string, SqlStorageValue>>) =>
  v.parse(v.array(keyRowSchema), cursor.toArray()).map((row) => row.key);

export const readMachine = (
  sql: SqlStorage,
  channel: string,
  key: string
): MachineRow | undefined =>
  v.parse(
    v.optional(machineRowSchema),
    sql
      .exec(
        `SELECT revision, start_id, transition_index, snapshot
         FROM durability_machines
         WHERE channel = ? AND key = ?`,
        channel,
        key
      )
      .toArray()[0]
  );

export const readRevision = (
  sql: SqlStorage,
  channel: string,
  key: string
): number =>
  v.parse(
    v.optional(revisionRowSchema),
    sql
      .exec(
        `SELECT revision FROM durability_machines
         WHERE channel = ? AND key = ?`,
        channel,
        key
      )
      .toArray()[0]
  )?.revision ?? 0;

export type MachineWrite = {
  channel: string;
  key: string;
  /** The revision the row is expected to have; 0 when there is none. */
  revision: number;
  nextRevision: number;
  startId: string;
  /** The index XState gives the instance's next transition. */
  transitionIndex: number;
  snapshot: string;
  hasLiveWork: boolean;
};

/**
 * Writes an instance's row as the next revision of the expected one. False
 * when the stored row is not at that revision, and then nothing is written.
 */
export const writeMachine = (sql: SqlStorage, write: MachineWrite): boolean => {
  const liveWork = write.hasLiveWork ? 1 : 0;

  const cursor =
    write.revision === 0
      ? sql.exec(
          `INSERT INTO durability_machines
             (channel, key, revision, start_id, transition_index, snapshot,
              live_work)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT DO NOTHING
           RETURNING revision`,
          write.channel,
          write.key,
          write.nextRevision,
          write.startId,
          write.transitionIndex,
          write.snapshot,
          liveWork
        )
      : sql.exec(
          `UPDATE durability_machines
           SET revision = ?, transition_index = ?, snapshot = ?, live_work = ?
           WHERE channel = ? AND key = ? AND revision = ?
           RETURNING revision`,
          write.nextRevision,
          write.transitionIndex,
          write.snapshot,
          liveWork,
          write.channel,
          write.key,
          write.revision
        );

  return cursor.toArray().length > 0;
};

export const deleteMachine = (
  sql: SqlStorage,
  channel: string,
  key: string
): void => {
  sql.exec(
    'DELETE FROM durability_machine_timers WHERE channel = ? AND machine = ?',
    channel,
    key
  );
  sql.exec(
    'DELETE FROM durability_machines WHERE channel = ? AND key = ?',
    channel,
    key
  );
};

export const readDeletionSequence = (
  sql: SqlStorage,
  channel: string
): number =>
  v.parse(
    v.optional(sequenceRowSchema),
    sql
      .exec(
        'SELECT sequence FROM durability_machine_deletions WHERE channel = ?',
        channel
      )
      .toArray()[0]
  )?.sequence ?? 0;

export const writeDeletionSequence = (
  sql: SqlStorage,
  channel: string,
  sequence: number
): void => {
  sql.exec(
    `INSERT OR REPLACE INTO durability_machine_deletions (channel, sequence)
     VALUES (?, ?)`,
    channel,
    sequence
  );
};

export const machineKeys = (sql: SqlStorage, channel: string): string[] =>
  keysOf(
    sql.exec(
      'SELECT key FROM durability_machines WHERE channel = ? ORDER BY key',
      channel
    )
  );

export const keysWithLiveWork = (sql: SqlStorage, channel: string): string[] =>
  keysOf(
    sql.exec(
      `SELECT key FROM durability_machines
       WHERE channel = ? AND live_work = 1`,
      channel
    )
  );

export type TimerIdentity = {
  channel: string;
  machine: string;
  /** The address of the actor that set the timer. */
  source: string;
  /** XState's key of the timer, without its occurrence, as JSON. */
  timer: string;
};

export const writeTimer = (
  sql: SqlStorage,
  timer: TimerIdentity & { occurrence: number | undefined; dueAt: number }
): void => {
  sql.exec(
    `INSERT OR REPLACE INTO durability_machine_timers
       (channel, machine, source, timer, occurrence, due_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    timer.channel,
    timer.machine,
    timer.source,
    timer.timer,
    timer.occurrence ?? null,
    timer.dueAt
  );
};

export const deleteTimer = (sql: SqlStorage, timer: TimerIdentity): boolean =>
  sql
    .exec(
      `DELETE FROM durability_machine_timers
       WHERE channel = ? AND machine = ? AND source = ? AND timer = ?
       RETURNING timer`,
      timer.channel,
      timer.machine,
      timer.source,
      timer.timer
    )
    .toArray().length > 0;

/**
 * Deletes the scheduling of a timer that is being fired, and leaves a later
 * scheduling of the same key alone.
 */
export const deleteFiredTimer = (
  sql: SqlStorage,
  channel: string,
  fired: TimerRow
): void => {
  sql.exec(
    `DELETE FROM durability_machine_timers
     WHERE channel = ? AND machine = ? AND source = ? AND timer = ?
       AND occurrence IS ?`,
    channel,
    fired.machine,
    fired.source,
    fired.timer,
    fired.occurrence
  );
};

export const postponeTimer = (
  sql: SqlStorage,
  channel: string,
  timer: TimerRow,
  dueAt: number,
  expectedStartId?: string
): void => {
  if (expectedStartId !== undefined) {
    sql.exec(
      `UPDATE durability_machine_timers SET due_at = ?
       WHERE channel = ? AND machine = ? AND source = ? AND timer = ?
         AND occurrence IS ?
         AND EXISTS (SELECT 1 FROM durability_machines
                     WHERE channel = ? AND key = ? AND start_id = ?)`,
      dueAt,
      channel,
      timer.machine,
      timer.source,
      timer.timer,
      timer.occurrence,
      channel,
      timer.machine,
      expectedStartId
    );

    return;
  }

  sql.exec(
    `UPDATE durability_machine_timers SET due_at = ?
     WHERE channel = ? AND machine = ? AND source = ? AND timer = ?
       AND occurrence IS ?`,
    dueAt,
    channel,
    timer.machine,
    timer.source,
    timer.timer,
    timer.occurrence
  );
};

const duePerPass = 100;

export const dueTimers = (
  sql: SqlStorage,
  channel: string,
  now: number
): TimerRow[] =>
  v.parse(
    v.array(timerRowSchema),
    sql
      .exec(
        `SELECT machine, source, timer, occurrence, due_at
         FROM durability_machine_timers
         WHERE channel = ? AND due_at <= ?
         ORDER BY due_at, machine, timer
         LIMIT ?`,
        channel,
        now,
        duePerPass
      )
      .toArray()
  );

export const keysWithDueTimers = (
  sql: SqlStorage,
  channel: string,
  now: number
): Set<string> =>
  new Set(
    keysOf(
      sql.exec(
        `SELECT DISTINCT machine AS key FROM durability_machine_timers
         WHERE channel = ? AND due_at <= ?`,
        channel,
        now
      )
    )
  );

export const earliestTimer = (
  sql: SqlStorage,
  channel: string
): number | undefined =>
  v.parse(
    timeRowSchema,
    sql
      .exec(
        `SELECT MIN(due_at) AS at FROM durability_machine_timers
         WHERE channel = ?`,
        channel
      )
      .one()
  ).at ?? undefined;
