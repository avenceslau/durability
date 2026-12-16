import { vi } from 'vitest';
import type { FakeStorage } from '../test-fakes';

const writeStatement =
  /^\s*(?<verb>INSERT|UPDATE|DELETE)\s+(?:OR\s+\w+\s+)?(?:INTO\s+|FROM\s+)?(?<table>\w+)/i;

const setClause =
  /\bSET\s+(?<assignments>[\s\S]+?)(?:\bWHERE\b|\bRETURNING\b|$)/i;

const assignedColumn = /(?<column>\w+)\s*=(?!=)/g;

type Index = { columns: Set<string> };

export type RowsWritten = {
  /** Rows written since the last `reset`, as a SQLite-backed Durable Object bills them. */
  total: () => number;
  reset: () => void;
};

/**
 * Counts rows written as a SQLite-backed Durable Object bills them: each
 * table row a statement changes, plus each index entry it changes. The fake
 * storage cannot observe index writes, so those are computed from the
 * schema: an insert or a delete writes an entry in every index of its table,
 * and an update in every index that holds a column it sets. The primary key
 * of a `WITHOUT ROWID` table is the table itself and adds nothing.
 */
export const countRowsWritten = (storage: FakeStorage): RowsWritten => {
  const sql = storage.sql;
  const exec = sql.exec.bind(sql);
  const indexesByTable = new Map<string, Index[]>();
  let written = 0;

  const indexesOf = (table: string): Index[] => {
    const known = indexesByTable.get(table);

    if (known !== undefined) {
      return known;
    }

    const { without_rowid: withoutRowid } = exec<{ without_rowid: number }>(
      'SELECT wr AS without_rowid FROM pragma_table_list WHERE name = ?',
      table
    ).one();

    const indexes = exec<{ name: string; origin: string }>(
      'SELECT name, origin FROM pragma_index_list(?)',
      table
    )
      .toArray()
      .filter((index) => !(withoutRowid === 1 && index.origin === 'pk'))
      .map((index) => ({
        columns: new Set(
          exec<{ name: string }>(
            'SELECT name FROM pragma_index_info(?)',
            index.name
          )
            .toArray()
            .map((column) => column.name)
        ),
      }));

    indexesByTable.set(table, indexes);

    return indexes;
  };

  const changedIndexes = (
    query: string,
    verb: string,
    table: string
  ): number => {
    const indexes = indexesOf(table);

    if (verb.toUpperCase() !== 'UPDATE') {
      return indexes.length;
    }

    const assignments = setClause.exec(query)?.groups?.['assignments'] ?? '';

    const columns = new Set(
      [...assignments.matchAll(assignedColumn)].map(
        (match) => match.groups?.['column'] ?? ''
      )
    );

    return indexes.filter((index) =>
      [...index.columns].some((column) => columns.has(column))
    ).length;
  };

  vi.spyOn(sql, 'exec').mockImplementation((query, ...bindings) => {
    const cursor = exec(query, ...bindings);
    const groups = writeStatement.exec(query)?.groups;
    const verb = groups?.['verb'];
    const table = groups?.['table'];

    if (verb === undefined || table === undefined) {
      return cursor;
    }

    // The fake runs a statement to the end before returning its cursor.
    const { count } = exec<{ count: number }>(
      'SELECT changes() AS count'
    ).one();

    written += count * (1 + changedIndexes(query, verb, table));

    return cursor;
  });

  return {
    total: () => written,
    reset: () => {
      written = 0;
    },
  };
};
