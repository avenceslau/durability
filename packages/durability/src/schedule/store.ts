import * as v from 'valibot';
import type { ScheduledRunOutcome } from './types.ts';

const scheduleRowSchema = v.object({
  version: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  expression: v.nullable(v.string()),
  next_at: v.nullable(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
  start_after: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  jitter_ms: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

const runStateSchema = v.picklist(['queued', 'running', 'complete', 'errored']);

export const runRowSchema = v.object({
  scheduled_time: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  due_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  state: runStateSchema,
  next_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  attempt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  error: v.nullable(v.string()),
});

type RunRow = v.InferOutput<typeof runRowSchema>;

const timeRowSchema = v.object({
  scheduled_time: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

export const dueRowSchema = v.object({
  scheduled_time: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  due_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

export type DueRow = v.InferOutput<typeof dueRowSchema>;

export const unreportedRowSchema = v.pick(runRowSchema, [
  'scheduled_time',
  'state',
]);

export const timedRowSchema = v.pick(runRowSchema, [
  'attempt',
  'scheduled_time',
  'next_at',
]);

const serializedErrorSchema = v.object({
  name: v.string(),
  message: v.string(),
});

type StoredSchedule = v.InferOutput<typeof scheduleRowSchema>;

export const readSchedule = (
  sql: SqlStorage,
  channel: string
): StoredSchedule | undefined =>
  v.parse(
    v.optional(scheduleRowSchema),
    sql
      .exec(
        `SELECT
             version,
             expression,
             next_at,
             start_after,
             jitter_ms
           FROM durability_schedule
           WHERE channel = ? AND id = 1`,
        channel
      )
      .toArray()[0]
  );

export const writeSchedule = (
  sql: SqlStorage,
  channel: string,
  schedule: StoredSchedule
): void => {
  sql.exec(
    `INSERT INTO durability_schedule (
       channel,
       id,
       version,
       expression,
       next_at,
       start_after,
       jitter_ms
     )
     VALUES (?, 1, ?, ?, ?, ?, ?)
     ON CONFLICT (channel, id) DO UPDATE SET
       version = excluded.version,
       expression = excluded.expression,
       next_at = excluded.next_at,
       start_after = excluded.start_after,
       jitter_ms = excluded.jitter_ms`,
    channel,
    schedule.version,
    schedule.expression,
    schedule.next_at,
    schedule.start_after,
    schedule.jitter_ms
  );
};

export const firesAt = (
  schedule: StoredSchedule | undefined
): number | undefined =>
  schedule === undefined || schedule.next_at === null
    ? undefined
    : schedule.next_at + schedule.jitter_ms;

export const scheduledTimes = (cursor: { toArray(): unknown[] }): number[] =>
  v
    .parse(v.array(timeRowSchema), cursor.toArray())
    .map((row) => row.scheduled_time);

export const outcomeOf = (row: RunRow): ScheduledRunOutcome =>
  row.state === 'errored'
    ? {
        status: 'errored',
        error: v.parse(serializedErrorSchema, JSON.parse(row.error ?? '{}')),
      }
    : { status: 'complete' };
