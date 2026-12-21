import * as v from 'valibot';
import { deleteStaleMemos } from '../memoize/index.js';
import {
  channelBindings,
  channelClause,
  tableOwner,
  type DurableTable,
} from '../shared/storage.js';
import type { ActiveExecution, ExecutionRow } from './attempts.js';

import type { Engine } from './engine.js';

const countRowSchema = v.object({
  count: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

/**
 * Called after a record may have settled. Successful completions pass the
 * executed row because some tables delete it on success; other changes pass
 * nothing and listeners re-read storage.
 */
export type SettlementListener = (completed?: ExecutionRow) => void;

export function createSettlementListeners(engine: Pick<Engine, 'transaction'>) {
  const watchers = new Map<string, Map<string, Set<SettlementListener>>>();

  /**
   * Aborts matching active handlers, then deletes one kind's records created
   * before the timestamp and reconciles the alarm in the same transaction.
   */
  async function purge(
    table: DurableTable,
    before: number,
    active: Map<string, ActiveExecution>,
    abortReason: string
  ): Promise<number> {
    if (!Number.isSafeInteger(before) || before < 0) {
      throw new RangeError('timestamp must be a non-negative safe integer');
    }

    for (const running of active.values()) {
      if (running.createdAt < before) {
        running.controller?.abort(new Error(abortReason));
      }
    }

    const where = `created_at < ?${channelClause(table)}`;
    const params = [before, ...channelBindings(table)];

    const removed = await engine.transaction((sql) => {
      const { count } = v.parse(
        countRowSchema,
        sql
          .exec(
            `SELECT COUNT(*) AS count FROM ${table.name} WHERE ${where}`,
            ...params
          )
          .toArray()[0]
      );

      sql.exec(`DELETE FROM ${table.name} WHERE ${where}`, ...params);
      deleteStaleMemos(sql, table);

      return count;
    });

    if (removed > 0) {
      for (const key of watchers.get(tableOwner(table))?.keys() ?? []) {
        notify(table, key);
      }
    }

    return removed;
  }

  /** In-memory only: listeners never survive eviction. */
  function watch(
    table: DurableTable,
    key: string,
    listener: SettlementListener
  ): () => void {
    const owner = tableOwner(table);

    const byKey =
      watchers.get(owner) ?? new Map<string, Set<SettlementListener>>();

    watchers.set(owner, byKey);
    const listeners = byKey.get(key) ?? new Set<SettlementListener>();
    byKey.set(key, listeners);
    listeners.add(listener);

    return () => {
      listeners.delete(listener);

      if (listeners.size === 0 && byKey.get(key) === listeners) {
        byKey.delete(key);
      }
    };
  }

  /** Call only after the change has committed. */
  function notify(
    table: DurableTable,
    key: string,
    completed?: ExecutionRow
  ): void {
    for (const listener of watchers.get(tableOwner(table))?.get(key) ?? []) {
      listener(completed);
    }
  }

  return { purge, watch, notify };
}
