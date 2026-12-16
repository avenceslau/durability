import {
  isNonRetryable,
  OutboxTimeoutError,
  reportFailure,
  retryAfterMsOf,
  serializeError,
  type SerializedError,
} from '../errors.js';
import type { Emit } from '../lifecycle.js';
import { isNonEmptyString, isThenable } from '../predicates.js';
import type { Engine } from '../scheduler/index.js';
import { deserialize, serialize } from '../serialization.js';
import type { DurableTable } from '../storage.js';
import type { QueueSettings } from './config.js';
import { entityOf, type QueuedOutboxEntry, type Staging } from './entries.js';
import * as v from 'valibot';

const queueTable: DurableTable = {
  name: 'durability_outbox_queue',
  key: 'position',
};

const nonNegativeInteger = v.pipe(v.number(), v.safeInteger(), v.minValue(0));

const positionSchema = v.pipe(v.number(), v.safeInteger(), v.gtValue(0));

const entryRowSchema = v.object({
  position: positionSchema,
  entry_key: v.string(),
  payload: v.string(),
  attempt: nonNegativeInteger,
  next_attempt_at: nonNegativeInteger,
  created_at: nonNegativeInteger,
});

type EntryRow = v.InferOutput<typeof entryRowSchema>;

const headTimeSchema = v.object({
  entry_key: v.string(),
  next_attempt_at: nonNegativeInteger,
});

type HeadTime = v.InferOutput<typeof headTimeSchema>;

const positionRowSchema = v.object({ position: positionSchema });

const queuedRowSchema = v.object({
  position: positionSchema,
  created_at: nonNegativeInteger,
  generation_id: v.string(),
});

type QueuedRow = v.InferOutput<typeof queuedRowSchema>;

/** The oldest entry of the channel: the only one that may be delivered. */
const readHead = (sql: SqlStorage, channel: string): EntryRow | undefined =>
  v.parse(
    v.optional(entryRowSchema),
    sql
      .exec(
        `SELECT position, entry_key, payload, attempt, next_attempt_at, created_at
         FROM durability_outbox_queue
         WHERE channel = ?
         ORDER BY position
         LIMIT 1`,
        channel
      )
      .toArray()[0]
  );

/** The head's key and attempt time, without its payload, for the scheduler's timing reads. */
const readHeadTime = (sql: SqlStorage, channel: string): HeadTime | undefined =>
  v.parse(
    v.optional(headTimeSchema),
    sql
      .exec(
        `SELECT entry_key, next_attempt_at FROM durability_outbox_queue
         WHERE channel = ?
         ORDER BY position
         LIMIT 1`,
        channel
      )
      .toArray()[0]
  );

/**
 * The entry the channel holds under `key`. No index is kept for it, since
 * each index entry is one more row written by every stage and settlement:
 * the lookup reads the channel's stored entries instead, which are few
 * unless its deliveries fall behind.
 */
const readQueued = (
  sql: SqlStorage,
  channel: string,
  key: string
): QueuedRow | undefined =>
  v.parse(
    v.optional(queuedRowSchema),
    sql
      .exec(
        `SELECT position, created_at, generation_id FROM durability_outbox_queue
         WHERE channel = ? AND entry_key = ?
         LIMIT 1`,
        channel,
        key
      )
      .toArray()[0]
  );

const deleteEntry = (
  sql: SqlStorage,
  channel: string,
  row: EntryRow
): boolean =>
  sql
    .exec(
      `DELETE FROM durability_outbox_queue
       WHERE channel = ? AND position = ? AND entry_key = ?
       RETURNING position`,
      channel,
      row.position,
      row.entry_key
    )
    .toArray().length > 0;

type EntryRetry = {
  attempt: number;
  nextAttemptAt: number;
  error: SerializedError;
};

const retryEntry = (
  sql: SqlStorage,
  channel: string,
  row: EntryRow,
  retry: EntryRetry
): boolean =>
  sql
    .exec(
      `UPDATE durability_outbox_queue
       SET attempt = ?, next_attempt_at = ?, last_error = ?, last_error_name = ?
       WHERE channel = ? AND position = ? AND entry_key = ?
       RETURNING position`,
      retry.attempt,
      retry.nextAttemptAt,
      retry.error.message,
      retry.error.name,
      channel,
      row.position,
      row.entry_key
    )
    .toArray().length > 0;

type Delivery<Reply> =
  | { status: 'delivered'; reply: Reply }
  | { status: 'failed'; error: unknown };

/** How long an entry whose settlement could not be recorded waits before it is delivered again. */
const unrecordedRetryMs = 15_000;

const entity = (channel: string, row: EntryRow) =>
  entityOf('queue', channel, {
    key: row.entry_key,
    generation: row.position,
  });

export class QueueMode<Value, Reply> {
  readonly #engine: Engine;
  readonly #settings: QueueSettings<Value, Reply>;
  readonly #emit: Emit;
  #deliveryRun: Promise<void> | undefined;
  /**
   * The head entry whose last settlement could not be written, with the time
   * from which it may be delivered again.
   */
  #unrecorded: { key: string; notBefore: number } | undefined;
  #attemptController: AbortController | undefined;
  /** Set when the scheduler destroys the object: nothing is delivered or written after it. */
  #stopped = false;

  constructor(
    engine: Engine,
    settings: QueueSettings<Value, Reply>,
    emit: Emit
  ) {
    this.#engine = engine;
    this.#settings = settings;
    this.#emit = emit;
    const { channel } = settings;

    engine.registerChannel({
      table: queueTable,
      channel,
      helper: 'An outbox',
      runDue: () => this.#runDue(),
      nextPendingAt: (sql) => readHeadTime(sql, channel)?.next_attempt_at,
      nextTimerAt: (sql) => this.#nextDeliveryAt(sql),
      stop: (abandoned) => this.#stop(abandoned),
    });
  }

  stage(sql: SqlStorage, key: string, value: Value): Staging {
    if (!isNonEmptyString(key)) {
      throw new TypeError('Outbox keys must be non-empty strings');
    }

    const { channel } = this.#settings;
    const queued = readQueued(sql, channel, key);

    if (queued !== undefined) {
      return {
        key,
        generation: queued.position,
        generationId: queued.generation_id,
        stagedAt: queued.created_at,
        isNew: false,
      };
    }

    const payload = serialize(value);
    const generationId = crypto.randomUUID();
    const stagedAt = Date.now();

    // The position only orders the entries the channel holds: a channel that
    // empties starts again at 1.
    const { position } = v.parse(
      positionRowSchema,
      sql
        .exec(
          `INSERT INTO durability_outbox_queue
             (channel, position, entry_key, payload, next_attempt_at, created_at,
              generation_id)
           SELECT ?, COALESCE(MAX(position), 0) + 1, ?, ?, ?, ?, ?
           FROM durability_outbox_queue WHERE channel = ?
           RETURNING position`,
          channel,
          key,
          payload,
          stagedAt,
          stagedAt,
          generationId,
          channel
        )
        .one()
    );

    return {
      key,
      generation: position,
      generationId,
      stagedAt,
      isNew: true,
    };
  }

  isStored(sql: SqlStorage, staged: Staging): boolean {
    return (
      sql
        .exec(
          `SELECT 1 FROM durability_outbox_queue
           WHERE channel = ? AND position = ? AND generation_id = ?`,
          this.#settings.channel,
          staged.generation,
          staged.generationId
        )
        .toArray().length > 0
    );
  }

  #nextDeliveryAt(sql: SqlStorage): number | undefined {
    // A run delivers the next due entry itself; a timer for an entry that is
    // already due would only start the alarm again and again meanwhile.
    if (this.#deliveryRun) {
      return undefined;
    }

    const head = readHeadTime(sql, this.#settings.channel);

    if (head === undefined) {
      return undefined;
    }

    return this.#deliverableAt(head);
  }

  #deliverableAt(head: HeadTime): number {
    const notBefore =
      this.#unrecorded?.key === head.entry_key ? this.#unrecorded.notBefore : 0;

    return Math.max(head.next_attempt_at, notBefore);
  }

  #runDue(): Promise<void> {
    this.#deliveryRun ??= this.#deliverDue().finally(() => {
      this.#deliveryRun = undefined;

      // A stage committed while the run was ending set no timer of its own.
      if (!this.#stopped) {
        this.#engine.refreshEarlyAlarm();
      }
    });

    return this.#deliveryRun;
  }

  async #stop(abandoned: AbortSignal): Promise<void> {
    this.#stopped = true;
    abandoned.addEventListener(
      'abort',
      () => this.#attemptController?.abort(abandoned.reason),
      { once: true }
    );
    // The caller that started the run gets its failure; this only waits.
    await this.#deliveryRun?.catch(() => undefined);
  }

  async #deliverDue(): Promise<void> {
    let head = this.#dueHead();

    while (head !== undefined) {
      // eslint-disable-next-line no-await-in-loop
      const release = await this.#engine.acquirePermit();

      try {
        // eslint-disable-next-line no-await-in-loop
        await this.#deliverHead(head);
      } finally {
        release();
      }

      head = this.#dueHead();
    }
  }

  #dueHead(): EntryRow | undefined {
    if (this.#stopped) {
      return undefined;
    }

    const head = readHead(this.#engine.sql, this.#settings.channel);

    if (head === undefined || this.#deliverableAt(head) > Date.now()) {
      return undefined;
    }

    return head;
  }

  async #deliverHead(row: EntryRow): Promise<void> {
    // Destroying may have begun while the delivery waited for its permit.
    if (this.#stopped) {
      return;
    }

    this.#unrecorded = undefined;
    const controller = new AbortController();
    this.#attemptController = controller;
    const startedAt = Date.now();

    const entry: QueuedOutboxEntry<Value> = {
      key: row.entry_key,
      // SAFETY: stage is the only writer of payloads, each serialized from a
      // Value.
      value: deserialize(row.payload) as Value,
      attempt: row.attempt + 1,
      stagedAt: row.created_at,
      signal: controller.signal,
    };

    this.#emit({
      ...entity(this.#settings.channel, row),
      type: 'attempt_started',
      timestamp: startedAt,
      attempt: entry.attempt,
    });

    const delivery = await this.#callDeliver(entry, controller);
    this.#attemptController = undefined;

    // The storage is being deleted; the entry goes with it.
    if (this.#stopped) {
      return;
    }

    try {
      this.#settle(row, entry, delivery, startedAt);
    } catch (error) {
      // Nothing of the attempt is recorded, so the entry still reads as due.
      // Delivering it again at once would repeat for as long as the storage
      // keeps failing.
      this.#unrecorded = {
        key: row.entry_key,
        notBefore: Date.now() + unrecordedRetryMs,
      };
      reportFailure(
        'durability.outbox.settle_failed',
        { channel: this.#settings.channel },
        error
      );
    }
  }

  #callDeliver(
    entry: QueuedOutboxEntry<Value>,
    controller: AbortController
  ): Promise<Delivery<Reply>> {
    const delivered = Promise.resolve().then(() =>
      this.#settings.deliver(entry)
    );

    // After a timeout nothing awaits the delivery, which may still reject.
    void delivered.catch(() => undefined);

    return this.#engine.timer
      .withTimeout(delivered, this.#settings.attemptTimeoutMs, () => {
        const error = new OutboxTimeoutError(this.#settings.attemptTimeoutMs);
        controller.abort(error);

        return error;
      })
      .then(
        (reply): Delivery<Reply> => ({ status: 'delivered', reply }),
        (error: unknown): Delivery<Reply> => ({ status: 'failed', error })
      );
  }

  #settle(
    row: EntryRow,
    entry: QueuedOutboxEntry<Value>,
    delivery: Delivery<Reply>,
    startedAt: number
  ): void {
    const timestamp = Date.now();

    const settled = {
      ...entity(this.#settings.channel, row),
      type: 'attempt_settled' as const,
      timestamp,
      attempt: entry.attempt,
      durationMs: Math.max(0, timestamp - startedAt),
    };

    if (delivery.status === 'delivered') {
      const deleted = this.#deleteSettled(row, 'onDelivered', () =>
        this.#settings.onDelivered?.(entry, delivery.reply)
      );

      if (deleted) {
        this.#emit({ ...settled, outcome: 'completed' });
      }

      return;
    }

    const error = serializeError(delivery.error);

    if (
      isNonRetryable(delivery.error) ||
      entry.attempt >= this.#settings.maxAttempts
    ) {
      const deleted = this.#deleteSettled(row, 'onDeadLettered', () =>
        this.#settings.onDeadLettered?.(entry, error)
      );

      if (!deleted) {
        return;
      }

      this.#emit({ ...settled, outcome: 'failed', error });

      if (this.#settings.onDeadLettered === undefined) {
        reportFailure(
          'durability.outbox.dead_lettered',
          { channel: this.#settings.channel, key: row.entry_key },
          delivery.error
        );
      }

      return;
    }

    const nextAttemptAt =
      timestamp +
      this.#settings.retryDelay(entry.attempt, retryAfterMsOf(delivery.error));

    const retried = this.#engine.commit((sql) =>
      retryEntry(sql, this.#settings.channel, row, {
        attempt: entry.attempt,
        nextAttemptAt,
        error,
      })
    );

    if (retried) {
      this.#emit({
        ...settled,
        outcome: 'retry_scheduled',
        nextAttemptAt,
        error,
      });
    }
  }

  /**
   * Deletes the settled entry and calls the application's handler in the
   * same commit, so whatever the handler writes commits with the deletion or
   * not at all. Reports whether the entry was still stored.
   */
  #deleteSettled(
    row: EntryRow,
    handlerName: 'onDelivered' | 'onDeadLettered',
    callHandler: () => void
  ): boolean {
    return this.#engine.commit((sql) => {
      if (!deleteEntry(sql, this.#settings.channel, row)) {
        return false;
      }

      const returned: unknown = callHandler();

      if (isThenable(returned)) {
        // Nothing awaits the promise, so its rejection must not go unhandled.
        Promise.resolve(returned).catch(() => undefined);

        throw new TypeError(
          `${handlerName} returned a promise; it runs inside the commit that settles the entry and must be synchronous`
        );
      }

      return true;
    });
  }
}
