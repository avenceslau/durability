import { FanoutEnqueueError } from './errors.js';
import * as v from 'valibot';
import { deleteMemos } from '../memoize/index.js';
import type { Engine } from '../scheduler/index.js';
import {
  deleteAttempt,
  type AttemptRef,
  type DurableTable,
} from '../shared/storage.js';
import { type Registration, firstAttemptAt } from './registration.js';

const fanoutMessageRowSchema = v.object({
  key: v.string(),
  id: v.string(),
  payload: v.string(),
  targets: v.string(),
  remaining: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  seq: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  created_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  generation_id: v.string(),
});

type FanoutMessageRow = v.InferOutput<typeof fanoutMessageRowSchema>;

export const deliveryRowSchema = v.object({
  id: v.string(),
  message_key: v.string(),
  target_id: v.string(),
  seq: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  status: v.literal('pending'),
  phase: v.picklist(['delivery', 'dead_letter']),
  attempt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  next_attempt_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  last_error: v.nullable(v.string()),
  last_error_name: v.nullable(v.string()),
  created_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  generation_id: v.string(),
  dead_lettered_at: v.nullable(
    v.pipe(v.number(), v.safeInteger(), v.minValue(0))
  ),
  dead_letter_reason: v.nullable(v.picklist(['explicit', 'exhausted'])),
});

export type DeliveryRow = v.InferOutput<typeof deliveryRowSchema>;

export const deliveriesTable: DurableTable = {
  name: 'durability_fanout_deliveries',
  key: 'id',
};

const countRowSchema = v.object({
  count: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

const seqRowSchema = v.object({
  seq: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

export const readManifest = (
  sql: SqlStorage,
  channel: string,
  key: string
): FanoutMessageRow | undefined =>
  v.parse(
    v.optional(fanoutMessageRowSchema),
    sql
      .exec(
        'SELECT * FROM durability_fanout_messages WHERE channel = ? AND key = ?',
        channel,
        key
      )
      .toArray()[0]
  );

export const attemptOf = (row: DeliveryRow): AttemptRef => ({
  key: row.id,
  generation: row.generation_id,
  attempt: row.attempt,
});

export type Claim = { row: DeliveryRow; message: FanoutMessageRow };

export class FanoutStore {
  readonly #engine: Engine;
  readonly #table: DurableTable & { channel: string };
  readonly #maxBatchSize: number;
  /**
   * Cached pending-delivery count. Counting the table on every enqueue costs
   * O(backlog), which made a shard that fell behind fall further behind. It is
   * hydrated once and kept exact by inserts and removals; a failed transaction
   * may leave it wrong, so it is discarded and recounted on the next read.
   */
  #pending: number | null = null;

  constructor(
    engine: Engine,
    table: DurableTable & { channel: string },
    maxBatchSize: number
  ) {
    this.#engine = engine;
    this.#table = table;
    this.#maxBatchSize = maxBatchSize;
  }

  register(sql: SqlStorage, batch: Registration, batchDelayMs: number) {
    const { entries, targets } = batch;

    const claims: Claim[] = [];

    for (const entry of entries) {
      const existing = readManifest(sql, this.#table.channel, entry.key);

      if (existing) {
        if (
          existing.id !== entry.id ||
          existing.payload !== entry.payload ||
          existing.targets !== JSON.stringify(targets)
        ) {
          throw new FanoutEnqueueError(
            `Deduplication key "${entry.key}" already identifies different work`
          );
        }

        continue;
      }

      const { seq } = v.parse(
        seqRowSchema,
        sql
          .exec(
            `UPDATE durability_fanout_seq
                 SET next_seq = next_seq + 1
                 WHERE id = 1
                 RETURNING next_seq - 1 AS seq`
          )
          .toArray()[0]
      );

      const message: FanoutMessageRow = {
        ...entry,
        targets: JSON.stringify(targets),
        remaining: targets.length,
        seq,
        created_at: Date.now(),
        generation_id: crypto.randomUUID(),
      };

      sql.exec(
        `INSERT INTO durability_fanout_messages
               (channel, key, id, payload, targets, remaining, seq,
                created_at, generation_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        this.#table.channel,
        message.key,
        message.id,
        message.payload,
        message.targets,
        message.remaining,
        message.seq,
        message.created_at,
        message.generation_id
      );

      for (const target of targets) {
        const row: DeliveryRow = {
          id: JSON.stringify([entry.key, target]),
          message_key: entry.key,
          target_id: target,
          seq: message.seq,
          generation_id: message.generation_id,
          created_at: message.created_at,
          status: 'pending',
          phase: 'delivery',
          attempt: 0,
          next_attempt_at: firstAttemptAt(message.created_at, batchDelayMs),
          last_error: null,
          last_error_name: null,
          dead_lettered_at: null,
          dead_letter_reason: null,
        };

        const inserted =
          sql
            .exec(
              `INSERT INTO durability_fanout_deliveries
                     (channel, id, message_key, target_id, seq, status, phase,
                      attempt, next_attempt_at, created_at, generation_id)
                   VALUES (?, ?, ?, ?, ?, 'pending', 'delivery', 0, ?, ?, ?)
                   ON CONFLICT(channel, id) DO NOTHING
                   RETURNING id`,
              this.#table.channel,
              row.id,
              row.message_key,
              row.target_id,
              row.seq,
              row.next_attempt_at,
              row.created_at,
              row.generation_id
            )
            .toArray().length > 0;

        if (!inserted) {
          throw new Error('Fanout manifest and delivery state disagree');
        }

        this.#adjustPending(1);
        claims.push({ row, message });
      }
    }

    return claims;
  }

  removeDelivery(sql: SqlStorage, row: DeliveryRow): boolean {
    if (!deleteAttempt(sql, this.#table, attemptOf(row))) {
      return false;
    }

    deleteMemos(sql, this.#table, row.id);

    this.#adjustPending(-1);
    sql.exec(
      `UPDATE durability_fanout_messages
       SET remaining = remaining - 1
       WHERE channel = ? AND key = ?`,
      this.#table.channel,
      row.message_key
    );
    sql.exec(
      `DELETE FROM durability_fanout_messages
       WHERE channel = ? AND key = ? AND remaining = 0`,
      this.#table.channel,
      row.message_key
    );

    return true;
  }

  async transaction<T>(write: (sql: SqlStorage) => T): Promise<T> {
    try {
      return await this.#engine.transaction(write);
    } catch (error) {
      this.#pending = null;
      throw error;
    }
  }

  pendingCount(): number {
    this.#pending ??= v.parse(
      countRowSchema,
      this.#engine.sql
        .exec(
          `SELECT COUNT(*) AS count FROM durability_fanout_deliveries
           WHERE channel = ? AND status = 'pending'`,
          this.#table.channel
        )
        .toArray()[0]
    ).count;

    return this.#pending;
  }

  #adjustPending(delta: number): void {
    if (this.#pending !== null) {
      this.#pending += delta;
    }
  }

  /**
   * First deliveries (attempt = 0) in sequence, then retries: two indexed
   * queries instead of one sort over every pending row.
   */
  listDue(target: string, now: number): DeliveryRow[] {
    const first = v.parse(
      v.array(deliveryRowSchema),
      this.#engine.sql
        .exec(
          `SELECT * FROM durability_fanout_deliveries
           WHERE channel = ? AND target_id = ? AND phase = 'delivery'
             AND status = 'pending' AND attempt = 0 AND next_attempt_at <= ?
           ORDER BY seq ASC
           LIMIT ?`,
          this.#table.channel,
          target,
          now,
          this.#maxBatchSize
        )
        .toArray()
    );

    if (first.length >= this.#maxBatchSize) {
      return first;
    }

    // Unary + keeps SQLite on the next_attempt_at index instead of scanning
    // every row in the channel through the primary key.
    const retries = v.parse(
      v.array(deliveryRowSchema),
      this.#engine.sql
        .exec(
          `SELECT * FROM durability_fanout_deliveries
           WHERE +channel = ? AND target_id = ? AND status = 'pending'
             AND attempt > 0 AND next_attempt_at <= ?
           ORDER BY seq ASC
           LIMIT ?`,
          this.#table.channel,
          target,
          now,
          this.#maxBatchSize - first.length
        )
        .toArray()
    );

    return [...first, ...retries];
  }
}
