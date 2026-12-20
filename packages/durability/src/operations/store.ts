import * as v from 'valibot';
import {
  DuplicateDurableCallError,
  DuplicateDurablePayloadError,
} from '../shared/errors.js';
import { canonical } from '../shared/serialization.js';
import { updateAttempt, type DurableTable } from '../shared/storage.js';

export const callRowSchema = v.object({
  id: v.string(),
  channel: v.string(),
  operation: v.string(),
  payload: v.string(),
  status: v.picklist(['pending', 'completed', 'failed']),
  result: v.nullable(v.string()),
  attempt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  next_attempt_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  last_error: v.nullable(v.string()),
  last_error_name: v.nullable(v.string()),
  completed_at: v.nullable(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
  created_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  generation_id: v.string(),
});

export type CallRow = v.InferOutput<typeof callRowSchema>;

export const callsTable: DurableTable = { name: 'durability_calls', key: 'id' };

export const readCall = (
  sql: SqlStorage,
  channel: string,
  id: string
): CallRow | undefined =>
  v.parse(
    v.optional(callRowSchema),
    sql
      .exec(
        'SELECT * FROM durability_calls WHERE channel = ? AND id = ?',
        channel,
        id
      )
      .toArray()[0]
  );

export const assertOperation = (
  id: string,
  existingOperation: string,
  requestedOperation: string
): void => {
  if (existingOperation !== requestedOperation) {
    throw new DuplicateDurableCallError(
      id,
      existingOperation,
      requestedOperation
    );
  }
};

export function registerCall(
  sql: SqlStorage,
  channel: string,
  input: { id: string; operation: string },
  payload: string,
  now: number,
  generation: string
) {
  const key = input.id;

  const created =
    sql
      .exec(
        `INSERT INTO durability_calls
               (id, channel, operation, payload, status, attempt,
                next_attempt_at, created_at, generation_id)
             VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)
             ON CONFLICT(channel, id) DO NOTHING
             RETURNING id`,
        key,
        channel,
        input.operation,
        payload,
        now,
        now,
        generation
      )
      .toArray().length > 0;

  const current = readCall(sql, channel, key);

  if (!current) {
    throw new Error(`Durable call "${input.id}" was not persisted`);
  }

  assertOperation(input.id, current.operation, input.operation);

  // Reuse is idempotent only for the same data; anything else is a caller
  // bug that would otherwise be dropped silently.
  if (!created && canonical(current.payload) !== canonical(payload)) {
    throw new DuplicateDurablePayloadError(input.id, input.operation);
  }

  return { inserted: created, winner: current };
}

export function dueCalls(sql: SqlStorage, channel: string, now: number) {
  return v.parse(
    v.array(v.object({ id: v.string() })),
    sql
      .exec(
        `SELECT id FROM durability_calls
           WHERE channel = ? AND status = 'pending' AND next_attempt_at <= ?
           ORDER BY next_attempt_at ASC
           LIMIT 100`,
        channel,
        now
      )
      .toArray()
  );
}

export function completeCall(
  sql: SqlStorage,
  table: DurableTable,
  call: CallRow,
  attempt: number,
  serialized: string
) {
  const timestamp = Date.now();

  const updated = updateAttempt(
    sql,
    table,
    { key: call.id, generation: call.generation_id, attempt },
    `status = 'completed', result = ?, last_error = NULL,
             last_error_name = NULL, completed_at = ?`,
    serialized,
    timestamp
  );

  return updated ? timestamp : undefined;
}
