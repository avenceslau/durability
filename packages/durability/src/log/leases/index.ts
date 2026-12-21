import type { Engine } from '../../scheduler/index.js';
import { reportFailure } from '../../shared/errors.js';
import { assertPositiveInteger } from '../../shared/policy.js';
import {
  commitCursor,
  readAllocatedEndExclusive,
  readCursor,
  setAllocation,
} from '../cursors.js';
import { LogLeaseError, LogTruncatedError } from '../errors.js';
import {
  claimHotLease,
  claimOldestPendingOrExpiredLease,
  countActiveLeases,
  deleteActiveLease,
  deleteSettledBefore,
  findClaimable,
  insertLease,
  leasesFrom,
  renewLease,
  settleLease,
  type LogLeaseRow,
} from './store.js';
import { retainedRanges } from '../ranges.js';
import type { LogReader, LeaseGap, LeaseRead } from '../reader.js';
import { assertUnicode, readBounds } from '../records.js';
import type { LogLease, LogLeaseOptions, LogRecord } from '../types.js';

type FreshRange = {
  consumer: string;
  allocated: number | undefined;
  committed: number | undefined;
  now: number;
  coldRead: boolean;
  from: number;
};

type Redelivery = {
  consumer: string;
  candidate: LogLeaseRow;
  now: number;
};

type LeaseStorage = Pick<Engine, 'sql' | 'transactionSync'>;

const defaultLeaseMs = 30_000;

export class LogLeases {
  readonly maxParallelism: number;
  readonly #leaseMs: number;
  readonly #maxAttempts: number | null;
  readonly #onPoison: NonNullable<LogLeaseOptions['onPoison']> | null;

  constructor(
    private readonly channel: string,
    private readonly maxBatchSize: number,
    options: LogLeaseOptions
  ) {
    this.maxParallelism = options.maxParallelism ?? 1;
    assertPositiveInteger('leases.maxParallelism', this.maxParallelism);
    this.#leaseMs = options.leaseMs ?? defaultLeaseMs;
    assertPositiveInteger('leases.leaseMs', this.#leaseMs);
    this.#maxAttempts = options.maxAttempts ?? null;

    if (this.#maxAttempts !== null) {
      assertPositiveInteger('leases.maxAttempts', this.#maxAttempts);
    }

    this.#onPoison = options.onPoison ?? null;
  }

  select(
    sql: SqlStorage,
    consumer: string
  ): FreshRange | Redelivery | undefined {
    const now = Date.now();

    if (this.#atCapacity(sql, consumer, now)) {
      return undefined;
    }

    const candidate = findClaimable(sql, this.channel, consumer, now);

    if (candidate) {
      return { consumer, candidate, now };
    }

    const committed = readCursor(sql, this.channel, consumer);
    const allocated = readAllocatedEndExclusive(sql, this.channel, consumer);
    const start = Math.max(committed ?? 0, allocated ?? 0);
    const bounds = readBounds(sql, this.channel, start);
    const from = Math.max(bounds.oldestOffset, start);

    return {
      consumer,
      allocated,
      committed,
      now,
      coldRead: from < bounds.hotOffset && from < bounds.nextOffset,
      from,
    };
  }

  claim<Body>(
    engine: LeaseStorage,
    selection: FreshRange,
    records: LogRecord<Body>[]
  ): LogLease<Body> | undefined {
    const { consumer, allocated, committed } = selection;
    const first = records[0]!.offset;
    const last = records[records.length - 1]!.offset;
    const batchId = crypto.randomUUID();
    const claimedAt = selection.coldRead ? Date.now() : selection.now;
    const expiresAt = claimedAt + this.#leaseMs;

    const claimed = engine.transactionSync((transaction) => {
      if (selection.coldRead) {
        const changed =
          readAllocatedEndExclusive(transaction, this.channel, consumer) !==
            allocated ||
          readCursor(transaction, this.channel, consumer) !== committed ||
          this.#atCapacity(transaction, consumer, claimedAt);

        if (changed) {
          return false;
        }
      }

      insertLease(transaction, this.channel, {
        batch_id: batchId,
        consumer,
        first_offset: first,
        last_offset: last,
        state: 'active',
        attempt: 1,
        expires_at: expiresAt,
        created_at: claimedAt,
      });
      setAllocation(transaction, this.channel, consumer, last + 1);

      return true;
    });

    if (!claimed) {
      return undefined;
    }

    return {
      batchId,
      consumer,
      records,
      firstOffset: first,
      lastOffset: last,
      attempt: 1,
      expiresAt,
    };
  }

  #atCapacity(sql: SqlStorage, consumer: string, now: number): boolean {
    return (
      countActiveLeases(sql, this.channel, consumer, now) >= this.maxParallelism
    );
  }

  async claimRedelivery<Body>(
    engine: LeaseStorage,
    reader: LogReader<Body>,
    { consumer, candidate, now }: Redelivery
  ): Promise<LogLease<Body> | undefined> {
    const sql = engine.sql;
    const bounds = readBounds(sql, this.channel, candidate.first_offset);
    const expected = candidate.last_offset - candidate.first_offset + 1;

    const hotRange =
      candidate.first_offset >= bounds.hotOffset &&
      candidate.last_offset < bounds.nextOffset;

    const records = hotRange
      ? reader.readHot(candidate.first_offset, expected)
      : [];

    const first = records[0];
    const last = records[expected - 1];

    const complete =
      records.length === expected &&
      first !== undefined &&
      last !== undefined &&
      first.offset === candidate.first_offset &&
      last.offset === candidate.last_offset;

    if (complete) {
      const batchId = crypto.randomUUID();
      const expiresAt = now + this.#leaseMs;

      const attempt = claimHotLease(
        sql,
        this.channel,
        candidate.batch_id,
        batchId,
        expiresAt
      );

      return this.#deliverOrPoison(
        engine,
        consumer,
        candidate,
        batchId,
        records,
        attempt,
        expiresAt
      );
    }

    const reclaimed = claimOldestPendingOrExpiredLease(
      sql,
      this.channel,
      consumer,
      now,
      crypto.randomUUID(),
      now + this.#leaseMs
    );

    if (!reclaimed) {
      return undefined;
    }

    return this.#redeliver(engine, reader, consumer, reclaimed);
  }

  async #redeliver<Body>(
    engine: LeaseStorage,
    reader: LogReader<Body>,
    consumer: string,
    reclaimed: LogLeaseRow
  ): Promise<LogLease<Body> | undefined> {
    const sql = engine.sql;
    let range: LeaseRead<Body>;

    try {
      range = await reader.readLeasedRange(reclaimed);
    } catch (error) {
      const released = settleLease(
        sql,
        this.channel,
        consumer,
        reclaimed.batch_id,
        'pending',
        0
      );

      if (!released) {
        return undefined;
      }

      throw error;
    }

    if ('gap' in range) {
      if (!this.#dropTrimmed(engine, reclaimed, range.gap)) {
        return undefined;
      }

      throw new LogTruncatedError(
        range.gap.requestedOffset,
        range.gap.oldestOffset
      );
    }

    // Reading can outlive the claim. Only the current holder may count a
    // delivery, and time spent fetching records is not processing time.
    const now = Date.now();

    if (reclaimed.expires_at <= now && this.#atCapacity(sql, consumer, now)) {
      return undefined;
    }

    const expiresAt = now + this.#leaseMs;

    const attempt = renewLease(
      sql,
      this.channel,
      reclaimed.batch_id,
      expiresAt
    );

    return this.#deliverOrPoison(
      engine,
      consumer,
      reclaimed,
      reclaimed.batch_id,
      range.records,
      attempt,
      expiresAt
    );
  }

  async #deliverOrPoison<Body>(
    engine: LeaseStorage,
    consumer: string,
    row: LogLeaseRow,
    batchId: string,
    records: LogRecord<Body>[],
    attempt: number | undefined,
    expiresAt: number
  ): Promise<LogLease<Body> | undefined> {
    if (attempt === undefined) {
      return undefined;
    }

    const lease: LogLease<Body> = {
      batchId,
      consumer,
      records,
      firstOffset: row.first_offset,
      lastOffset: row.last_offset,
      attempt,
      expiresAt,
    };

    const onPoison = this.#onPoison;

    if (
      this.#maxAttempts === null ||
      onPoison === null ||
      lease.attempt <= this.#maxAttempts
    ) {
      return lease;
    }

    // Terminal intent is durable before the callback runs, so a failing
    // handler cannot resurrect a range that already exhausted its attempts.
    this.settleAndAdvance(engine, consumer, lease.batchId, 'skipped');

    try {
      await onPoison(lease);
    } catch (error) {
      reportFailure(
        'durability.log.poison_handler.failed',
        { channel: this.channel, consumer },
        error
      );
    }

    return undefined;
  }

  #dropTrimmed(
    engine: LeaseStorage,
    lease: LogLeaseRow,
    gap: LeaseGap
  ): boolean {
    return engine.transactionSync((sql) => {
      if (!deleteActiveLease(sql, this.channel, lease.batch_id)) {
        return false;
      }

      const ranges = retainedRanges(
        lease,
        gap.requestedOffset,
        gap.oldestOffset
      );

      for (const range of ranges) {
        insertLease(sql, this.channel, {
          ...lease,
          ...range,
          batch_id: crypto.randomUUID(),
          state: 'pending',
          expires_at: 0,
        });
      }

      this.#advanceCursor(sql, lease.consumer);

      return true;
    });
  }

  settleAndAdvance(
    engine: LeaseStorage,
    consumer: string,
    batchId: string,
    state: 'acked' | 'skipped'
  ): void {
    engine.transactionSync((sql) => {
      assertUnicode(consumer);

      const settled = settleLease(
        sql,
        this.channel,
        consumer,
        batchId,
        state,
        Date.now()
      );

      if (!settled) {
        throw new LogLeaseError(batchId);
      }

      this.#advanceCursor(sql, consumer);
    });
  }

  #advanceCursor(sql: SqlStorage, consumer: string): void {
    // Offsets below the retained window are gone for everyone; a cursor
    // stranded there could never meet the ranges leased after them.
    const from = Math.max(
      readCursor(sql, this.channel, consumer) ?? 0,
      readBounds(sql, this.channel).oldestOffset
    );

    let cursor = from;

    // Ranges settled while an earlier one was outstanding wait behind it; when
    // it settles the cursor must pass all of them, however many pages that is.
    for (let page = true; page; ) {
      const candidates = leasesFrom(
        sql,
        this.channel,
        consumer,
        cursor,
        this.maxBatchSize
      );

      page = candidates.length === this.maxBatchSize;

      for (const row of candidates) {
        if (row.first_offset > cursor) {
          const bounds = readBounds(sql, this.channel, cursor);
          cursor = Math.max(cursor, bounds.oldestOffset);
        }

        const contiguous = row.first_offset <= cursor;
        const done = row.state === 'acked' || row.state === 'skipped';

        if (!contiguous || !done) {
          page = false;
          break;
        }

        cursor = Math.max(cursor, row.last_offset + 1);
      }
    }

    if (cursor > from) {
      commitCursor(sql, this.channel, consumer, cursor, Date.now());
    }

    // A consumer's ranges never overlap and the walk stopped at the first gap
    // or unsettled range, so every settled range past that ends beyond the
    // cursor and stays.
    deleteSettledBefore(sql, this.channel, consumer, cursor);
  }
}
