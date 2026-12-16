import {
  OutboxTimeoutError,
  serializeError,
  type SerializedError,
} from '../errors.js';
import type { Emit } from '../lifecycle.js';
import { isNonEmptyString } from '../predicates.js';
import type { Engine } from '../scheduler/index.js';
import { deserialize, serialize } from '../serialization.js';
import {
  claimAttempt,
  deleteAttempt,
  updateAttempt,
  type DurableTable,
} from '../storage.js';
import { maxDelayMs, type ReplaceSettings } from './config.js';
import { entityOf, type OutboxEntry, type Staging } from './entries.js';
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

/**
 * Allocates a version from a durable counter that survives row deletion.
 * Versions must keep increasing across the whole object after acknowledged
 * rows are deleted, since sinks keep the highest one they saw; no row of the
 * outbox itself outlives its acknowledgement to hold that number.
 */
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

type Publication = {
  failure: SerializedError | undefined;
  retries: Map<string, number | undefined>;
};

const rowId = (channel: string, key: string): string =>
  JSON.stringify([channel, key]);

const entity = (row: OutboxRow) =>
  entityOf('replace', row.channel, {
    key: row.entry_key,
    generation: row.version,
  });

export class ReplaceMode<Value> {
  readonly #engine: Engine;
  readonly #settings: ReplaceSettings<Value>;
  readonly #emit: Emit;
  readonly #table: DurableTable;
  #publishRun: Promise<void> | undefined;
  #stopped = false;

  constructor(engine: Engine, settings: ReplaceSettings<Value>, emit: Emit) {
    this.#engine = engine;
    this.#settings = settings;
    this.#emit = emit;
    this.#table = { ...outboxTable, channel: settings.channel };

    engine.registerChannel({
      table: outboxTable,
      channel: settings.channel,
      helper: 'An outbox',
      runDue: () => this.#runDue(),
      stop: () => this.#stop(),
      hasUndelivered: (sql) =>
        sql
          .exec(
            `SELECT 1 FROM ${this.#table.name} WHERE channel = ? LIMIT 1`,
            settings.channel
          )
          .toArray().length > 0,
    });
  }

  isStored(sql: SqlStorage, staged: Staging): boolean {
    return (
      sql
        .exec(
          `SELECT 1 FROM durability_outbox
           WHERE channel = ? AND id = ? AND generation_id = ?`,
          this.#settings.channel,
          rowId(this.#settings.channel, staged.key),
          staged.generationId
        )
        .toArray().length > 0
    );
  }

  discard(sql: SqlStorage, key: string): void {
    sql.exec(
      'DELETE FROM durability_outbox WHERE channel = ? AND id = ?',
      this.#settings.channel,
      rowId(this.#settings.channel, key)
    );
  }

  stage(sql: SqlStorage, key: string, value: Value): Staging {
    if (!isNonEmptyString(key)) {
      throw new TypeError('Outbox keys must be non-empty strings');
    }

    const { channel } = this.#settings;
    const payload = serialize(value);
    const version = nextVersion(sql);
    const generationId = crypto.randomUUID();
    const stagedAt = Date.now();

    // Replacing the generation fences any in-flight publication of an older
    // version: its acknowledgement can no longer delete this row.
    sql.exec(
      `INSERT OR REPLACE INTO durability_outbox
       (id, channel, entry_key, version, payload, status, attempt,
        next_attempt_at, last_error, last_error_name, created_at, generation_id)
       VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, ?, ?)`,
      rowId(channel, key),
      channel,
      key,
      version,
      payload,
      this.#firstAttemptAt(stagedAt),
      stagedAt,
      generationId
    );

    return {
      key,
      generation: version,
      generationId,
      stagedAt,
      isNew: true,
    };
  }

  async #stop(): Promise<void> {
    this.#stopped = true;
    // The caller that started the run gets its failure; this only waits.
    await this.#publishRun?.catch(() => undefined);
  }

  #firstAttemptAt(createdAt: number): number {
    if (this.#settings.batchDelayMs === 0) {
      return createdAt;
    }

    return (
      Math.ceil(createdAt / this.#settings.batchDelayMs) *
      this.#settings.batchDelayMs
    );
  }

  async #runDue(): Promise<void> {
    if (this.#publishRun) {
      return this.#publishRun;
    }

    if (this.#stopped) {
      return undefined;
    }

    // Every transaction reconciles the alarm; one per idle run keeps re-arming
    // it while anything else on the scheduler is due, such as a running operation.
    if (
      listDueForChannel(this.#engine.sql, this.#settings.channel, Date.now(), 1)
        .length === 0
    ) {
      return undefined;
    }

    // The permit is taken before claiming the channel, so nothing that holds
    // the channel ever waits for a permit.
    const release = await this.#engine.acquirePermit();

    try {
      if (this.#publishRun) {
        return await this.#publishRun;
      }

      return await this.#exclusive(() => this.#runBatch());
    } finally {
      release();
    }
  }

  /**
   * Publishes a key's pending version now, even one waiting out a retry
   * delay or batch window, serialized with the channel's other publish runs,
   * and reports whether nothing is left pending for it. Takes no scheduler
   * permit, so a caller holding the last one cannot deadlock.
   */
  async publishNow(key: string): Promise<boolean> {
    const pending = () =>
      this.#engine.sql
        .exec(
          'SELECT 1 FROM durability_outbox WHERE channel = ? AND id = ?',
          this.#settings.channel,
          rowId(this.#settings.channel, key)
        )
        .toArray().length > 0;

    while (this.#publishRun) {
      // eslint-disable-next-line no-await-in-loop
      await this.#publishRun.catch(() => undefined);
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
      if (this.#publishRun === running) {
        this.#publishRun = undefined;
      }
    });

    this.#publishRun = running;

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
        this.#settings.channel,
        key === undefined ? Date.now() : Number.MAX_SAFE_INTEGER,
        this.#settings.maxBatchSize,
        key
      );

      const deadline = Date.now() + this.#settings.attemptTimeoutMs;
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
    const publication = await this.#callPublish(claims, startedAt);

    // The storage is being deleted; the entries go with it.
    if (this.#stopped) {
      return;
    }

    await this.#settle(claims, publication, startedAt);
  }

  async #callPublish(
    claims: OutboxRow[],
    startedAt: number
  ): Promise<Publication> {
    const retries = new Map<string, number | undefined>();
    let open = true;

    const entries = claims.map(
      (row): OutboxEntry<Value> => ({
        key: row.entry_key,
        version: row.version,
        // SAFETY: stage is the only writer of payloads, each serialized from
        // a Value.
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
          return this.#settings.publish(entries);
        }

        return undefined;
      });
    } catch (error) {
      failure = serializeError(error);
    } finally {
      open = false;
    }

    return { failure, retries };
  }

  async #settle(
    claims: OutboxRow[],
    { failure, retries }: Publication,
    startedAt: number
  ): Promise<void> {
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
          Date.now() +
          (retries.get(row.id) ?? this.#settings.retryDelay(row.attempt));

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

    const settledEvent = (row: OutboxRow) => ({
      ...entity(row),
      type: 'attempt_settled' as const,
      timestamp,
      attempt: row.attempt,
      durationMs: Math.max(0, timestamp - startedAt),
    });

    for (const row of acknowledged) {
      this.#emit({ ...settledEvent(row), outcome: 'completed' });
    }

    for (const { row, nextAttemptAt } of retried) {
      this.#emit({
        ...settledEvent(row),
        outcome: 'retry_scheduled',
        nextAttemptAt,
        error: retryError,
      });
    }
  }

  #deadline<Result>(run: () => Result | Promise<Result>): Promise<Result> {
    return this.#engine.timer.withTimeout(
      Promise.resolve().then(run),
      this.#settings.attemptTimeoutMs,
      () => new OutboxTimeoutError(this.#settings.attemptTimeoutMs)
    );
  }
}
