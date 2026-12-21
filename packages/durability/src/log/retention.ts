import type { Engine } from '../scheduler/index.js';
import { assertPositiveInteger } from '../shared/policy.js';
import { isNonEmptyString } from '../shared/predicates.js';
import { decodeRecord } from './reader.js';
import {
  readRecords,
  takeWhile,
  takeWithinBytesIncludingFirst,
} from './records.js';
import {
  clearPendingFlush,
  countRecords,
  findSegment,
  insertSegment,
  listOldestRecordMetadata,
  readPendingFlush,
  setPendingFlush,
  hotPayloadBytes,
  trimOldestBelowInTransaction,
  type LogRecordMetadata,
  type PendingFlushRow,
} from './segments.js';
import type { DurabilityLogConfig, LogColdStorage } from './types.js';

export type ResolvedLogRetention = {
  maxAgeMs: number | null;
  maxRecords: number | null;
  maxBytes: number | null;
};

const maxSegmentPayloadBytes = 64 * 1024 * 1024;

/**
 * A single object holds a hot window, not an unbounded log, so the byte
 * budget is capped well below the platform's per-object limit.
 */
export const maxLogBytes = 1_073_741_824;

export const resolveRetention = (
  config: Pick<DurabilityLogConfig, 'retention'>
): ResolvedLogRetention | null => {
  const { retention } = config;

  if (retention === undefined) {
    return null;
  }

  const maxAgeMs = retention.maxAgeMs ?? null;
  const maxRecords = retention.maxRecords ?? null;
  const maxBytes = retention.maxBytes ?? null;

  if (maxAgeMs !== null) {
    assertPositiveInteger('retention.maxAgeMs', maxAgeMs);
  }

  if (maxRecords !== null) {
    assertPositiveInteger('retention.maxRecords', maxRecords);
  }

  if (maxBytes !== null) {
    assertPositiveInteger('retention.maxBytes', maxBytes);

    if (maxBytes > maxLogBytes) {
      throw new RangeError(
        `retention.maxBytes must not exceed ${maxLogBytes} bytes`
      );
    }
  }

  return { maxAgeMs, maxRecords, maxBytes };
};

export class RetentionPass {
  readonly #cutoff: number | null;

  constructor(
    private readonly engine: Pick<Engine, 'sql' | 'transactionSync'>,
    private readonly channel: string,
    private readonly maxBatchSize: number,
    private readonly retention: ResolvedLogRetention
  ) {
    const { maxAgeMs } = retention;
    // Taken once: a cutoff that moved with each cold write would keep one
    // call flushing the records appended while it ran.
    this.#cutoff = maxAgeMs === null ? null : Date.now() - maxAgeMs;
  }

  deleteExpired(): number {
    let removed = 0;

    for (;;) {
      const oldest = listOldestRecordMetadata(
        this.engine.sql,
        this.channel,
        this.maxBatchSize
      );

      const expiring = this.#expiring(oldest);
      const last = expiring[expiring.length - 1];

      if (!last) {
        return removed;
      }

      const deleted = this.engine.transactionSync((sql) =>
        trimOldestBelowInTransaction(
          sql,
          this.channel,
          last.offset + 1,
          expiring.length
        )
      );

      removed += deleted;

      if (deleted < expiring.length) {
        return removed;
      }
    }
  }

  /**
   * Each flush records its range before the cold write, then indexes the
   * segment, deletes the records, and clears the range in one transaction. A
   * retried write for a first offset therefore carries the same records,
   * whether the earlier write failed, lost its response, or the object
   * restarted, and however many records were appended meanwhile.
   */
  async flushExpired<Body>(cold: LogColdStorage<Body>): Promise<number> {
    let removed = 0;

    for (;;) {
      const sql = this.engine.sql;

      const oldest = listOldestRecordMetadata(
        sql,
        this.channel,
        this.maxBatchSize
      );

      const [hot] = oldest;

      if (!hot) {
        return removed;
      }

      const hotOffset = hot.offset;
      const flushed = findSegment(sql, this.channel, hotOffset);

      if (flushed) {
        // Earlier versions indexed a segment outside the transaction that
        // deleted its records, so a crash in between left both. The records
        // are readable from cold storage; only the deletion is left.
        removed += this.engine.transactionSync((transaction) =>
          trimOldestBelowInTransaction(
            transaction,
            this.channel,
            flushed.last_offset + 1,
            flushed.last_offset - hotOffset + 1
          )
        );
        continue;
      }

      const pending = readPendingFlush(sql, this.channel);

      // A pending range that no longer starts at the oldest record lost its
      // records to a trim while cold storage was not configured.
      const flush =
        pending?.first_offset === hotOffset
          ? pending
          : this.#recordNextFlush(oldest, hotOffset);

      if (!flush) {
        return removed;
      }

      const count = flush.last_offset - flush.first_offset + 1;
      const rows = readRecords(sql, this.channel, flush.first_offset, count);

      // eslint-disable-next-line no-await-in-loop
      const locator = await cold.write({
        channel: this.channel,
        firstOffset: flush.first_offset,
        lastOffset: flush.last_offset,
        records: rows.map(decodeRecord<Body>),
      });

      if (!isNonEmptyString(locator)) {
        throw new TypeError('Cold storage must return a non-empty locator');
      }

      const deleted = this.engine.transactionSync((transaction) => {
        const current = readPendingFlush(transaction, this.channel);

        const pendingRangeChanged =
          current === undefined ||
          current.first_offset !== flush.first_offset ||
          current.last_offset !== flush.last_offset;

        if (pendingRangeChanged) {
          return 0;
        }

        insertSegment(transaction, this.channel, {
          first_offset: flush.first_offset,
          last_offset: flush.last_offset,
          locator,
          bytes: rows.reduce((total, row) => total + row.bytes, 0),
          flushed_at: Date.now(),
        });
        clearPendingFlush(transaction, this.channel);

        return trimOldestBelowInTransaction(
          transaction,
          this.channel,
          flush.last_offset + 1,
          count
        );
      });

      removed += deleted;

      if (deleted < count) {
        return removed;
      }
    }
  }

  #recordNextFlush(
    oldest: readonly LogRecordMetadata[],
    hotOffset: number
  ): PendingFlushRow | undefined {
    const batch = takeWithinBytesIncludingFirst(
      this.#expiring(oldest),
      (row) => row.bytes,
      maxSegmentPayloadBytes
    );

    const last = batch[batch.length - 1];

    if (!last) {
      return undefined;
    }

    const flush = { first_offset: hotOffset, last_offset: last.offset };
    setPendingFlush(this.engine.sql, this.channel, flush);

    return flush;
  }

  #expiring(oldest: readonly LogRecordMetadata[]): LogRecordMetadata[] {
    const { maxRecords, maxBytes } = this.retention;

    const excess =
      maxRecords === null
        ? 0
        : Math.max(0, countRecords(this.engine.sql, this.channel) - maxRecords);

    const heldBytes =
      maxBytes === null ? 0 : hotPayloadBytes(this.engine.sql, this.channel);

    let overBytes = maxBytes === null ? 0 : Math.max(0, heldBytes - maxBytes);

    return takeWhile(oldest, (row, index) => {
      const reclaiming = overBytes > 0;
      overBytes -= row.bytes;

      return (
        index < excess ||
        reclaiming ||
        (this.#cutoff !== null && row.appended_at < this.#cutoff)
      );
    });
  }
}
