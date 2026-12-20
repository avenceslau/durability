import * as v from 'valibot';
import type { Engine } from '../scheduler/index.js';
import { memoizedKeys } from '../memoize/index.js';
import { listCreated, type DurableTable } from '../shared/storage.js';
import type { UntypedRecord, UntypedSource } from '../tracker/source.js';
import {
  alarmRowSchema,
  type AlarmRow,
  alarmsTable,
  readAlarm,
} from './store.js';

const alarmRecord = (sql: SqlStorage, row: AlarmRow): UntypedRecord => ({
  id: row.name,
  name: row.name,
  generation: row.generation_id,
  createdAt: row.created_at,
  state:
    row.status === 'pending'
      ? {
          status: 'pending',
          attempt: row.attempt,
          nextAttemptAt: row.next_attempt_at,
          lastError: row.last_error,
          memoized: memoizedKeys(
            sql,
            { ...alarmsTable, channel: row.channel },
            row.name,
            row.generation_id
          ),
        }
      : {
          status: 'failed',
          attempt: row.attempt,
          error: {
            name: row.last_error_name ?? 'Error',
            message: row.last_error ?? 'Durable alarm failed',
          },
        },
});

/** Success deletes an occurrence, so only pending and failed ones are listed. */
export function trackedAlarms(
  engine: Engine,
  table: DurableTable & { channel: string }
): UntypedSource {
  const sql = engine.sql;

  return {
    get: async (name) => {
      const row = readAlarm(sql, table.channel, name);

      return row && alarmRecord(sql, row);
    },
    list: async ({ limit, cursor, status, name }) => {
      const page = listCreated(sql, table, 'name', {
        limit,
        after: cursor,
        status,
        name,
      });

      const records = v
        .parse(v.array(alarmRowSchema), page.rows)
        .map((row) => alarmRecord(sql, row));

      return page.next === undefined
        ? { records }
        : { records, cursor: page.next };
    },
    watch: (name, listener) => {
      return engine.watch(table, name, (completed) => {
        if (!completed) {
          listener();

          return;
        }

        listener({
          id: name,
          name,
          generation: completed.generation_id,
          createdAt: completed.created_at,
          state: { status: 'completed', result: undefined },
        });
      });
    },
  };
}
