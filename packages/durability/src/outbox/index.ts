import { traceLifecycle, traceMethods } from '../dev.js';
import {
  OutboxTimeoutError,
  reportFailure,
  serializeError,
  type SerializedError,
} from '../errors.js';
import type {
  DurabilityLifecycleEvent,
  Emit,
  LifecycleHook,
  OutboxLifecycleEntity,
} from '../lifecycle.js';
import { durabilityOutboxMigrations } from './migrations.js';
import {
  migrateCapability,
  type DurabilityMigrationResult,
} from '../migrations.js';
import {
  assertPositiveInteger,
  type DurabilityRetryOptions,
} from '../policy.js';
import { isFunction, isNonEmptyString } from '../predicates.js';
import {
  assertChannel,
  defaultChannel,
  engineFor,
  type Engine,
  type SchedulerAttachment,
} from '../scheduler/index.js';
import { deserialize, serialize } from '../serialization.js';
import {
  claimAttempt,
  deleteAttempt,
  updateAttempt,
  type DurableTable,
} from '../storage.js';
import { exponential, jitter } from '../utils.js';
import * as v from 'valibot';

const outboxTable: DurableTable = { name: 'durability_outbox', key: 'id' };

const outboxRowSchema = v.object({
  id: v.string(),
  channel: v.string(),
  entry_key: v.string(),
  version: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
  payload: v.string(),
  status: v.literal('pending'),
  attempt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  next_attempt_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  last_error: v.nullable(v.string()),
  last_error_name: v.nullable(v.string()),
  created_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  generation_id: v.string(),
});

type OutboxRow = v.InferOutput<typeof outboxRowSchema>;

const versionRowSchema = v.object({
  version: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
});

const listDueForChannel = (
  sql: SqlStorage,
  channel: string,
  now: number,
  limit: number,
  key?: string
): OutboxRow[] =>
  v.parse(
    v.array(outboxRowSchema),
    sql
      .exec(
        `SELECT * FROM durability_outbox
         WHERE channel = ? AND status = 'pending' AND next_attempt_at <= ?
           AND (? IS NULL OR entry_key = ?)
         ORDER BY next_attempt_at ASC, version ASC
         LIMIT ?`,
        channel,
        now,
        key ?? null,
        key ?? null,
        limit
      )
      .toArray()
  );

/** Allocates a version from a durable counter that survives row deletion. */
const nextVersion = (sql: SqlStorage): number => {
  const { version } = v.parse(
    versionRowSchema,
    sql
      .exec(
        `UPDATE durability_outbox_seq
         SET next_version = next_version + 1
         WHERE id = 1
         RETURNING next_version - 1 AS version`
      )
      .toArray()[0]
  );

  if (!Number.isSafeInteger(version + 1)) {
    throw new RangeError('Outbox version exhausted');
  }

  return version;
};

/** The newest staged version of one key, handed to `publish`. */
export type OutboxEntry<Value> = {
  key: string;
  /** Monotonic across the whole Durable Object; newer stages are larger. */
  version: number;
  value: Value;
  /** One-based publication attempt for this version. */
  attempt: number;
  stagedAt: number;
  /**
   * Keeps this entry pending instead of acknowledging it when `publish`
   * returns. Only callable while `publish` is running.
   */
  retry(delayMs?: number): void;
};

export type DurabilityOutboxConfig<Value> = SchedulerAttachment & {
  /**
   * Stable channel ID. Outboxes on one scheduler share storage, partitioned by
   * channel, and each owns its own `publish`. Defaults to `default`.
   */
  channel?: string;
  /**
   * Publishes a batch of the newest pending versions. Returning acknowledges
   * every entry not marked with `retry()`; throwing retries the whole batch.
   * Sinks must be idempotent on `(key, version)` and keep the highest version.
   */
  publish(entries: OutboxEntry<Value>[]): void | Promise<void>;
  /** Defaults to 50. */
  maxBatchSize?: number;
  /**
   * Rounds first publication up to the next multiple of this delay so stages
   * within one window share a batch. Defaults to 0.
   */
  batchDelayMs?: number;
  /** Maximum duration of one `publish` call. Defaults to 60 seconds. */
  attemptTimeoutMs?: number;
  /** Publication is retried until acknowledged; only the delay is configurable. */
  retries?: Pick<DurabilityRetryOptions, 'delay'>;
  onLifecycleEvent?: LifecycleHook;
};

/** A lifecycle event for one of this outbox's entries. */
export type DurabilityOutboxEvent = Extract<
  DurabilityLifecycleEvent,
  { entityKind: 'outbox_entry' }
>;

/**
 * Package-internal: stages inside a transaction another helper already holds,
 * so its reports commit atomically with that helper's own rows. Assigned by
 * the class's static block.
 */
export let stageWithin: <Value>(
  outbox: DurabilityOutbox<Value>,
  sql: SqlStorage,
  key: string,
  value: Value
) => number;

/**
 * Package-internal: drops a key's pending version inside a held transaction.
 * An in-flight publication of it still completes, but its acknowledgement and
 * retry both miss.
 */
export let discardWithin: (
  outbox: DurabilityOutbox<never>,
  sql: SqlStorage,
  key: string
) => void;

/**
 * Package-internal: publishes a key's pending version now, even one waiting
 * out a retry delay or batch window, serialized with the channel's other
 * publish runs, and reports whether nothing is left pending for it. Takes no
 * scheduler permit, so a caller holding the last one cannot deadlock.
 */
export let publishNow: (
  outbox: DurabilityOutbox<never>,
  key: string
) => Promise<boolean>;

const infrastructureRetryMs = 60_000;

// setTimeout overflows past 2^31 - 1 ms, and it keeps every derived timestamp
// far inside the safe-integer range the storage indexes accept.
const maxDelayMs = 2 ** 31 - 1;

const rowId = (channel: string, key: string): string =>
  JSON.stringify([channel, key]);

const entity = (row: OutboxRow): OutboxLifecycleEntity => ({
  entityKind: 'outbox_entry',
  channel: row.channel,
  id: row.entry_key,
  generation: String(row.version),
});

/**
 * A composable DO capability: keyed latest-state publication. Stage the
 * newest value for a key in the same transaction as the state it describes;
 * the outbox republishes the newest version until `publish` acknowledges it.
 * Superseded versions are coalesced and may never be published.
 */
export class DurabilityOutbox<Value = unknown> {
  readonly #engine: Engine;
  readonly #channel: string;
  readonly #publish: DurabilityOutboxConfig<Value>['publish'];
  readonly #maxBatchSize: number;
  readonly #batchDelayMs: number;
  readonly #attemptTimeoutMs: number;
  readonly #delay: (attempt: number) => number;
  readonly #emit: Emit;
  /** The channel's rows, a range of the table's primary key. */
  readonly #table: DurableTable;
  /** The channel's one publish run, never one still waiting for a permit. */
  #running: Promise<void> | undefined;
  /** Set when the scheduler destroys the object: nothing is published or written after it. */
  #stopped = false;

  constructor(config: DurabilityOutboxConfig<Value>) {
    this.#channel = assertChannel('Outbox', config.channel ?? defaultChannel);
    this.#table = { ...outboxTable, channel: this.#channel };

    if (!isFunction(config.publish)) {
      throw new TypeError('Outbox requires a publish function');
    }

    this.#maxBatchSize = config.maxBatchSize ?? 50;
    assertPositiveInteger('maxBatchSize', this.#maxBatchSize);
    this.#batchDelayMs = config.batchDelayMs ?? 0;

    if (!Number.isSafeInteger(this.#batchDelayMs) || this.#batchDelayMs < 0) {
      throw new RangeError('batchDelayMs must be a non-negative integer');
    }

    this.#attemptTimeoutMs = config.attemptTimeoutMs ?? 60_000;
    assertPositiveInteger('attemptTimeoutMs', this.#attemptTimeoutMs);

    if (this.#attemptTimeoutMs > maxDelayMs) {
      throw new RangeError(`attemptTimeoutMs must be at most ${maxDelayMs}`);
    }

    if (this.#batchDelayMs > maxDelayMs) {
      throw new RangeError(`batchDelayMs must be at most ${maxDelayMs}`);
    }

    this.#delay =
      config.retries?.delay ?? ((attempt) => jitter(exponential(attempt)));
    this.#publish = config.publish;

    this.#engine = engineFor(config);
    this.#emit = traceLifecycle(this.#engine.emitter(config.onLifecycleEvent));
    this.#engine.migrateSchema('outbox', durabilityOutboxMigrations);
    this.#attach();
  }

  static migrate(
    context: Pick<DurableObjectState, 'storage'>,
    target?: string | null
  ): DurabilityMigrationResult {
    return migrateCapability(
      context.storage,
      'outbox',
      durabilityOutboxMigrations,
      target
    );
  }

  alarm(info?: AlarmInvocationInfo): Promise<void> {
    return this.#engine.alarm(info);
  }

  /**
   * Durably stages the newest value for `key` and returns its version. On a
   * SQLite-backed object, staging inside `ctx.storage.transaction()` commits
   * atomically with the application's own writes in that transaction.
   */
  async stage(key: string, value: Value): Promise<number> {
    const row = await this.#engine.transaction((sql) =>
      this.#stageIn(sql, key, value)
    );

    this.#emitRegistered(row);

    return row.version;
  }

  /**
   * Stages the newest value for `key` in a synchronous commit and returns its
   * version, as `stage` does. Inside `ctx.storage.transactionSync()`, or
   * inside another helper's synchronous commit, the stage joins the caller's
   * transaction: it commits with the caller's writes, or is rolled back with
   * them and leaves no trace.
   */
  stageSync(key: string, value: Value): number {
    const row = this.#engine.commit((sql) => this.#stageIn(sql, key, value));

    // By the next microtask the caller's synchronous transaction has ended;
    // the row is still stored only if it committed.
    queueMicrotask(() => {
      try {
        if (this.#isStored(row)) {
          this.#emitRegistered(row);
        }
      } catch (error) {
        reportFailure(
          'durability.outbox.stage_check_failed',
          { channel: this.#channel },
          error
        );
      }
    });

    return row.version;
  }

  #isStored(row: OutboxRow): boolean {
    return (
      this.#engine.sql
        .exec(
          `SELECT 1 FROM durability_outbox
           WHERE channel = ? AND id = ? AND generation_id = ?`,
          row.channel,
          row.id,
          row.generation_id
        )
        .toArray().length > 0
    );
  }

  #stageIn(sql: SqlStorage, key: string, value: Value): OutboxRow {
    if (!isNonEmptyString(key)) {
      throw new TypeError('Outbox keys must be non-empty strings');
    }

    const payload = serialize(value);
    const version = nextVersion(sql);
    const createdAt = Date.now();

    const staged: OutboxRow = {
      id: rowId(this.#channel, key),
      channel: this.#channel,
      entry_key: key,
      version,
      payload,
      status: 'pending',
      attempt: 0,
      next_attempt_at: this.#firstAttemptAt(createdAt),
      last_error: null,
      last_error_name: null,
      created_at: createdAt,
      // A rolled-back stage also rolls back the version counter, so the next
      // stage of the key can reuse its version. The deferred check in
      // stageSync tells the two apart only by a generation never reused.
      generation_id: crypto.randomUUID(),
    };

    // Replacing the generation fences any in-flight publication of an older
    // version: its acknowledgement can no longer delete this row.
    sql.exec(
      `INSERT OR REPLACE INTO durability_outbox
       (id, channel, entry_key, version, payload, status, attempt,
        next_attempt_at, last_error, last_error_name, created_at, generation_id)
       VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, ?, ?)`,
      staged.id,
      staged.channel,
      staged.entry_key,
      staged.version,
      staged.payload,
      staged.next_attempt_at,
      staged.created_at,
      staged.generation_id
    );

    return staged;
  }

  #emitRegistered(row: OutboxRow): void {
    this.#emit({
      ...entity(row),
      type: 'registered',
      timestamp: row.created_at,
      attempt: 0,
    });
  }

  static {
    stageWithin = (outbox, sql, key, value) => {
      const row = outbox.#stageIn(sql, key, value);
      outbox.#emitRegistered(row);

      return row.version;
    };

    discardWithin = (outbox, sql, key) => {
      sql.exec(
        'DELETE FROM durability_outbox WHERE channel = ? AND id = ?',
        outbox.#channel,
        rowId(outbox.#channel, key)
      );
    };

    publishNow = (outbox, key) => outbox.#publishNow(key);
  }

  #attach(): void {
    this.#engine.registerChannel({
      table: outboxTable,
      channel: this.#channel,
      helper: 'An outbox',
      runDue: () => this.#runDue(),
      stop: () => this.#stop(),
    });
  }

  /** Stops publishing and waits for the publication in flight. */
  async #stop(): Promise<void> {
    this.#stopped = true;
    // The caller that started the run gets its failure; this only waits.
    await this.#running?.catch(() => undefined);
  }

  // Rounding up to a shared boundary makes every stage in the window due together.
  #firstAttemptAt(createdAt: number): number {
    if (this.#batchDelayMs === 0) {
      return createdAt;
    }

    return Math.ceil(createdAt / this.#batchDelayMs) * this.#batchDelayMs;
  }

  async #runDue(): Promise<void> {
    if (this.#running) {
      return this.#running;
    }

    if (this.#stopped) {
      return undefined;
    }

    // Every transaction reconciles the alarm; one per idle run keeps re-arming
    // it while anything else on the scheduler is due, such as a running operation.
    if (
      listDueForChannel(this.#engine.sql, this.#channel, Date.now(), 1)
        .length === 0
    ) {
      return undefined;
    }

    // The permit is taken before claiming the channel, so nothing that holds
    // the channel ever waits for a permit.
    const release = await this.#engine.acquirePermit();

    try {
      if (this.#running) {
        return await this.#running;
      }

      return await this.#exclusive(() => this.#runBatch());
    } finally {
      release();
    }
  }

  async #publishNow(key: string): Promise<boolean> {
    const pending = () =>
      this.#engine.sql
        .exec(
          'SELECT 1 FROM durability_outbox WHERE channel = ? AND id = ?',
          this.#channel,
          rowId(this.#channel, key)
        )
        .toArray().length > 0;

    while (this.#running) {
      // eslint-disable-next-line no-await-in-loop
      await this.#running.catch(() => undefined);
    }

    if (this.#stopped) {
      return false;
    }

    if (!pending()) {
      return true;
    }

    await this.#exclusive(() => this.#runBatch(key));

    return !pending();
  }

  #exclusive(run: () => Promise<void>): Promise<void> {
    const running = run().finally(() => {
      if (this.#running === running) {
        this.#running = undefined;
      }
    });

    this.#running = running;

    return running;
  }

  async #runBatch(key?: string): Promise<void> {
    if (this.#stopped) {
      return;
    }

    const claims = await this.#engine.transaction((sql) => {
      // No run is in flight here, so a key's future attempt time is only a delay to skip.
      const due = listDueForChannel(
        sql,
        this.#channel,
        key === undefined ? Date.now() : Number.MAX_SAFE_INTEGER,
        this.#maxBatchSize,
        key
      );

      const deadline = Date.now() + this.#attemptTimeoutMs;
      const claimed: OutboxRow[] = [];

      for (const row of due) {
        // A crash mid-publication leaves the claim due again at the deadline.
        const attempt = claimAttempt(
          sql,
          this.#table,
          row.id,
          row.generation_id,
          Number.MAX_SAFE_INTEGER,
          deadline
        );

        if (attempt === undefined) {
          continue;
        }

        claimed.push({ ...row, attempt });
      }

      return claimed;
    });

    if (!this.#stopped && claims.length > 0) {
      await this.#publishBatch(claims);
    }
  }

  async #publishBatch(claims: OutboxRow[]): Promise<void> {
    const startedAt = Date.now();
    const retries = new Map<string, number | undefined>();
    let open = true;

    const entries = claims.map(
      (row): OutboxEntry<Value> => ({
        key: row.entry_key,
        version: row.version,
        // SAFETY: #stageIn is the only writer of payloads, each serialized
        // from a Value.
        value: deserialize(row.payload) as Value,
        attempt: row.attempt,
        stagedAt: row.created_at,
        retry: (delayMs) => {
          if (!open) {
            throw new Error(
              'Outbox entries can only be retried while publish is running'
            );
          }

          if (
            delayMs !== undefined &&
            (!Number.isSafeInteger(delayMs) ||
              delayMs < 0 ||
              delayMs > maxDelayMs)
          ) {
            throw new RangeError(
              `delayMs must be an integer from 0 to ${maxDelayMs}`
            );
          }

          retries.set(row.id, delayMs);
        },
      })
    );

    for (const row of claims) {
      this.#emit({
        ...entity(row),
        type: 'attempt_started',
        timestamp: startedAt,
        attempt: row.attempt,
      });
    }

    let failure: SerializedError | undefined;

    try {
      await this.#deadline(() => {
        if (!this.#stopped) {
          return this.#publish(entries);
        }

        return undefined;
      });
    } catch (error) {
      failure = serializeError(error);
    } finally {
      open = false;
    }

    // The storage is being deleted; the entries go with it.
    if (this.#stopped) {
      return;
    }

    const retryError = failure ?? {
      name: 'Retry',
      message: 'Retried by publisher',
    };

    const acknowledged: OutboxRow[] = [];
    const retried: Array<{ row: OutboxRow; nextAttemptAt: number }> = [];
    await this.#engine.transaction((sql) => {
      for (const row of claims) {
        const ref = {
          key: row.id,
          generation: row.generation_id,
          attempt: row.attempt,
        };

        if (failure === undefined && !retries.has(row.id)) {
          if (deleteAttempt(sql, this.#table, ref)) {
            acknowledged.push(row);
          }

          continue;
        }

        const nextAttemptAt =
          Date.now() + (retries.get(row.id) ?? this.#retryDelay(row.attempt));

        const settled = updateAttempt(
          sql,
          this.#table,
          ref,
          'next_attempt_at = ?, last_error = ?, last_error_name = ?',
          nextAttemptAt,
          retryError.message,
          retryError.name
        );

        if (settled) {
          retried.push({ row, nextAttemptAt });
        }
      }
    });

    const timestamp = Date.now();
    const durationMs = Math.max(0, timestamp - startedAt);

    for (const row of acknowledged) {
      this.#emit({
        ...entity(row),
        type: 'attempt_settled',
        timestamp,
        attempt: row.attempt,
        durationMs,
        outcome: 'completed',
      });
    }

    for (const { row, nextAttemptAt } of retried) {
      this.#emit({
        ...entity(row),
        type: 'attempt_settled',
        timestamp,
        attempt: row.attempt,
        durationMs,
        outcome: 'retry_scheduled',
        nextAttemptAt,
        error: retryError,
      });
    }
  }

  // A broken delay policy must not strand the entry: fall back to a fixed delay.
  #retryDelay(attempt: number): number {
    try {
      const delay = Math.round(this.#delay(attempt));

      if (Number.isSafeInteger(delay) && delay >= 0 && delay <= maxDelayMs) {
        return delay;
      }
    } catch (error) {
      reportFailure(
        'durability.outbox.retry_policy_failed',
        { channel: this.#channel },
        error
      );
    }

    return infrastructureRetryMs;
  }

  #deadline<Result>(run: () => Result | Promise<Result>): Promise<Result> {
    return this.#engine.timer.withTimeout(
      Promise.resolve().then(run),
      this.#attemptTimeoutMs,
      () => new OutboxTimeoutError(this.#attemptTimeoutMs)
    );
  }
}

traceMethods(DurabilityOutbox.prototype, 'DurabilityOutbox');
