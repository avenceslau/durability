import * as v from 'valibot';
import { deleteMemos } from '../memoize/index.ts';
import type { DurableTable } from '../shared/storage.ts';

export const alarmRowSchema = v.object({
  name: v.string(),
  channel: v.string(),
  generation_id: v.string(),
  status: v.picklist(['pending', 'failed']),
  scheduled_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  next_attempt_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  attempt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  last_error: v.nullable(v.string()),
  last_error_name: v.nullable(v.string()),
  created_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

export type AlarmRow = v.InferOutput<typeof alarmRowSchema>;

export const alarmsTable: DurableTable = {
  name: 'durability_alarms',
  key: 'name',
};

const upsertOccurrence = (
  sql: SqlStorage,
  occurrence: {
    channel: string;
    name: string;
    generation: string;
    scheduledTime: number;
    createdAt: number;
  }
): void => {
  sql.exec(
    `INSERT INTO durability_alarms
       (name, channel, generation_id, status, scheduled_at,
        next_attempt_at, attempt, last_error, last_error_name, created_at)
     VALUES (?, ?, ?, 'pending', ?, ?, 0, NULL, NULL, ?)
     ON CONFLICT(channel, name) DO UPDATE SET
       generation_id = excluded.generation_id,
       status = excluded.status,
       scheduled_at = excluded.scheduled_at,
       next_attempt_at = excluded.next_attempt_at,
       attempt = excluded.attempt,
       last_error = excluded.last_error,
       last_error_name = excluded.last_error_name,
       created_at = excluded.created_at`,
    occurrence.name,
    occurrence.channel,
    occurrence.generation,
    occurrence.scheduledTime,
    occurrence.scheduledTime,
    occurrence.createdAt
  );
};

// Turns a settled occurrence into the next one in place, so no moment exists
// where a recurring alarm has no row.
export const nextOccurrenceAssignments = `generation_id = ?, status = 'pending',
  scheduled_at = ?, next_attempt_at = ?, attempt = 0, last_error = NULL,
  last_error_name = NULL, created_at = ?`;

export type ScheduledOccurrence = {
  name: string;
  generation: string;
  scheduledTime: number;
  createdAt: number;
};

export type OccurrenceChange = ScheduledOccurrence & { replaced: boolean };

export const readAlarm = (
  sql: SqlStorage,
  channel: string,
  name: string
): AlarmRow | undefined =>
  v.parse(
    v.optional(alarmRowSchema),
    sql
      .exec(
        'SELECT * FROM durability_alarms WHERE channel = ? AND name = ?',
        channel,
        name
      )
      .toArray()[0]
  );

export function replaceFailedOccurrence(
  sql: SqlStorage,
  channel: string,
  previousGeneration: string,
  occurrence: ScheduledOccurrence
): boolean {
  const { generation, scheduledTime, createdAt, name } = occurrence;

  return (
    sql
      .exec(
        `UPDATE durability_alarms SET ${nextOccurrenceAssignments}
                 WHERE channel = ? AND name = ? AND generation_id = ?
                 RETURNING name`,
        generation,
        scheduledTime,
        scheduledTime,
        createdAt,
        channel,
        name,
        previousGeneration
      )
      .toArray().length > 0
  );
}

export function scheduleOccurrence(
  table: DurableTable & { channel: string },
  sql: SqlStorage,
  name: string,
  scheduledTime: number,
  now: number,
  mode: 'replace' | 'ifEarlier' | 'ifAbsent',
  runningGeneration?: string
): OccurrenceChange | undefined {
  const row =
    mode === 'replace' ? undefined : readAlarm(sql, table.channel, name);

  if (row?.status === 'pending' && mode === 'ifAbsent') {
    return undefined;
  }

  // A running handler can queue one successor. Further requests see the
  // successor's generation and can only bring that occurrence forward.
  if (row?.status === 'pending' && row.generation_id !== runningGeneration) {
    if (row.attempt > 0 || row.next_attempt_at <= scheduledTime) {
      return undefined;
    }

    sql.exec(
      `UPDATE durability_alarms SET scheduled_at = ?, next_attempt_at = ?
         WHERE channel = ? AND name = ? AND generation_id = ?`,
      scheduledTime,
      scheduledTime,
      table.channel,
      name,
      row.generation_id
    );

    return {
      name,
      generation: row.generation_id,
      scheduledTime,
      createdAt: now,
      replaced: false,
    };
  }

  const generation = crypto.randomUUID();
  upsertOccurrence(sql, {
    channel: table.channel,
    name,
    generation,
    scheduledTime,
    createdAt: now,
  });
  deleteMemos(sql, table, name);

  return {
    name,
    generation,
    scheduledTime,
    createdAt: now,
    replaced: mode === 'replace' || row !== undefined,
  };
}

export function dueAlarms(sql: SqlStorage, channel: string, now: number) {
  return v.parse(
    v.array(alarmRowSchema),
    sql
      .exec(
        `SELECT * FROM durability_alarms
             WHERE channel = ? AND status = 'pending' AND next_attempt_at <= ?
             ORDER BY next_attempt_at ASC
             LIMIT 100`,
        channel,
        now
      )
      .toArray()
  );
}
