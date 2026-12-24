import * as v from 'valibot';
import type { Engine } from '../scheduler/index.ts';
import { deserialize } from '../shared/serialization.ts';
import { memoizedKeys } from '../memoize/index.ts';
import { listCreated, type DurableTable } from '../shared/storage.ts';
import type { UntypedRecord, UntypedSource } from '../tracker/source.ts';
import type { DurableOperationResult } from './types.ts';
import { callRowSchema, type CallRow, callsTable, readCall } from './store.ts';

export const callState = (
  call: CallRow
): Exclude<DurableOperationResult<unknown>, { status: 'not_found' }> => {
  if (call.status === 'pending') {
    return {
      status: 'pending',
      attempt: call.attempt,
      nextAttemptAt: call.next_attempt_at,
      lastError: call.last_error,
    };
  }

  if (call.status === 'failed') {
    return {
      status: 'failed',
      attempt: call.attempt,
      error: {
        name: call.last_error_name ?? 'Error',
        message: call.last_error ?? 'Durable operation failed',
      },
    };
  }

  if (call.result === null) {
    throw new Error(`Completed durable call "${call.id}" has no result`);
  }

  return { status: 'completed', result: deserialize(call.result) };
};

const callRecord = (sql: SqlStorage, call: CallRow): UntypedRecord => {
  const state = callState(call);

  return {
    id: call.id,
    name: call.operation,
    generation: call.generation_id,
    createdAt: call.created_at,
    state:
      state.status === 'pending'
        ? {
            ...state,
            memoized: memoizedKeys(
              sql,
              { ...callsTable, channel: call.channel },
              call.id,
              call.generation_id
            ),
          }
        : state,
  };
};

export function trackedCalls(
  engine: Engine,
  table: DurableTable & { channel: string }
): UntypedSource {
  const sql = engine.sql;

  return {
    get: async (id) => {
      const call = readCall(sql, table.channel, id);

      return call && callRecord(sql, call);
    },
    list: async ({ limit, cursor, status, name }) => {
      const page = listCreated(sql, table, 'operation', {
        limit,
        after: cursor,
        status,
        name,
      });

      const records = v
        .parse(v.array(callRowSchema), page.rows)
        .map((call) => callRecord(sql, call));

      return page.next === undefined
        ? { records }
        : { records, cursor: page.next };
    },
    watch: (id, listener) => engine.watch(table, id, () => listener()),
  };
}
