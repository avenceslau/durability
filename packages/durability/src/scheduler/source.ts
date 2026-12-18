import type { DurableMigrations } from '@durability/storage';
import { isFunction, isNonEmptyString, isThenable } from '../predicates.js';

/** Custom work scheduled from a Durable Object's own SQLite rows. */
export type SchedulerSource = {
  /** Stable across deployments, unique on this object. Use lowercase letters, digits and underscores. */
  id: string;
  /** Applied on registration, with a separate migration history per source. */
  migrations?: DurableMigrations;
  /** Read-only. Return the earliest Unix timestamp in milliseconds, or undefined when idle. */
  nextAt(sql: SqlStorage): number | undefined;
  /** Advance the due rows in one synchronous transaction. Stage external work through an outbox. */
  runDue(context: { sql: SqlStorage; now: number }): undefined;
};

export type SchedulerRegistration = {
  /** Commit writes and update the object's alarm together. The callback must not return a promise. */
  commit<T>(
    write: (sql: SqlStorage) => T extends PromiseLike<unknown> ? never : T
  ): T;
};

export function validateSource(source: SchedulerSource): void {
  if (!isNonEmptyString(source.id) || !/^[a-z][a-z0-9_]*$/u.test(source.id)) {
    throw new TypeError(
      'Scheduler source id must start with a lowercase letter and contain only lowercase letters, digits and underscores'
    );
  }

  if (!isFunction(source.nextAt) || !isFunction(source.runDue)) {
    throw new TypeError(
      'Scheduler source requires nextAt and runDue functions'
    );
  }
}

export function synchronous<T>(value: T, callback: string): T {
  if (isThenable(value)) {
    Promise.resolve(value).catch(() => undefined);
    throw new TypeError(`Scheduler source ${callback} must be synchronous`);
  }

  return value;
}

export function sourceDeadline(
  source: SchedulerSource,
  sql: SqlStorage
): number | undefined {
  const due = synchronous(source.nextAt(sql), 'nextAt');

  if (due !== undefined && (!Number.isSafeInteger(due) || due < 0)) {
    throw new RangeError(
      `Invalid deadline for scheduler source "${source.id}"`
    );
  }

  return due;
}
