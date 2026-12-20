import {
  RoutingLoad,
  type EnqueueResult,
  type LoadSnapshot,
} from '../routing/load.js';
import {
  assertChannel,
  defaultChannel,
  engineFor,
  type Engine,
} from '../scheduler/index.js';
import { traceMethods } from '../shared/dev.js';
import { serializeError } from '../shared/errors.js';
import { migrateCapability } from '../shared/migrations.js';
import { assertPositiveInteger } from '../shared/policy.js';
import { isNonEmptyString } from '../shared/predicates.js';
import { serialize } from '../shared/serialization.js';
import { commitCursor, readCursor, readCursors } from './cursors.js';
import { LogAppendError, LogLeaseError, LogTruncatedError } from './errors.js';
import { listLeases, settleLease, type LogLeaseRow } from './leases/store.js';
import { LogLeases } from './leases/index.js';
import {
  durabilityLogLeaseMigrations,
  durabilityLogMigrations,
} from './migrations.js';
import { LogReader } from './reader.js';
import {
  appendRecords,
  readBounds,
  splitPayload,
  utf8Bytes,
  type LogAppendRow,
} from './records.js';
import { assertRetention, RetentionPass } from './retention.js';
import { discardBelow, forgetSegmentsBefore } from './segments.js';
import type {
  DurabilityLogConfig,
  LogAppendInput,
  LogBounds,
  LogColdStorage,
  LogLease,
  LogLeaseReadOptions,
  LogPage,
  LogReadOptions,
  LogRetention,
} from './types.js';

export type { LogLeaseRow } from './leases/store.js';

export type {
  DurabilityLogConfig,
  LogAppendInput,
  LogBounds,
  LogColdStorage,
  LogLease,
  LogLeaseOptions,
  LogLeaseReadOptions,
  LogPage,
  LogReadOptions,
  LogRecord,
  LogRetention,
  LogSegment,
} from './types.js';

export { maxLogBytes } from './retention.js';

export class DurabilityLog<Body = unknown> {
  readonly #engine: Engine;
  readonly #channel: string;
  readonly #routing: RoutingLoad;
  readonly #retention: LogRetention | undefined;
  readonly #cold: LogColdStorage<Body> | undefined;
  readonly #reader: LogReader<Body>;
  readonly #leases: LogLeases | undefined;
  readonly #maxBatchSize: number;
  readonly #encoder = new TextEncoder();

  constructor(config: DurabilityLogConfig<Body>) {
    this.#channel = assertChannel(
      'DurabilityLog',
      config.channel ?? defaultChannel
    );
    assertUnicode(this.#channel);
    this.#maxBatchSize = config.maxBatchSize ?? 100;
    assertPositiveInteger('maxBatchSize', this.#maxBatchSize);

    assertRetention(config);

    this.#routing = config.routing ?? new RoutingLoad();
    this.#retention = config.retention;
    this.#cold = config.cold;

    const leases = config.leases;

    if (leases) {
      this.#leases = new LogLeases(this.#channel, this.#maxBatchSize, leases);
    }

    this.#engine = engineFor(config);
    this.#reader = new LogReader(
      this.#engine,
      this.#channel,
      this.#cold,
      this.#encoder
    );

    this.#engine.migrateSchema('log', durabilityLogMigrations);

    if (this.#leases) {
      this.#engine.migrateSchema('logLeases', durabilityLogLeaseMigrations);
    }

    this.#engine.claimChannel(
      'durability_log_records',
      this.#channel,
      'DurabilityLog'
    );
  }

  static migrate(
    context: Pick<DurableObjectState, 'storage'>,
    target?: string | null
  ) {
    return migrateCapability(
      context.storage,
      'log',
      durabilityLogMigrations,
      target
    );
  }

  /**
   * Appends the batch atomically. Definite input rejections return
   * success:false; storage and commit uncertainty throws, so a caller never
   * reads a transport failure as a definite rejection.
   */
  async append(
    records: LogAppendInput<Body> | LogAppendInput<Body>[]
  ): Promise<EnqueueResult<number[]>> {
    const finish = this.#routing.begin('inbound');

    try {
      const inputs = Array.isArray(records) ? records : [records];
      let rows: LogAppendRow[];

      try {
        if (inputs.length === 0) {
          throw new LogAppendError('Append requires at least one record');
        }

        if (inputs.length > this.#maxBatchSize) {
          throw new LogAppendError(
            `Append of ${inputs.length} records exceeds maxBatchSize ${this.#maxBatchSize}`
          );
        }

        rows = inputs.map((input) => {
          if (input.deduplicationKey === '') {
            throw new LogAppendError(
              'Append deduplication keys must be non-empty'
            );
          }

          const key = input.deduplicationKey ?? crypto.randomUUID();
          assertUnicode(key);

          const payload = serialize(input.body);
          const bytes = utf8Bytes(this.#encoder, payload);

          return {
            dedup_key: key,
            parts: splitPayload(this.#encoder, payload, bytes),
            bytes,
          };
        });
      } catch (error) {
        if (!(error instanceof LogAppendError)) {
          throw error;
        }

        return {
          success: false,
          error: serializeError(error),
          load: await this.load(),
        };
      }

      const appendedAt = Date.now();

      const offsets = this.#engine.transactionSync((sql) =>
        appendRecords(sql, this.#channel, rows, appendedAt)
      );

      return { success: true, value: offsets, load: await this.load() };
    } finally {
      finish();
    }
  }

  async read(options: LogReadOptions): Promise<LogPage<Body>> {
    const limit = options.limit ?? this.#maxBatchSize;
    assertPositiveInteger('limit', limit);
    assertByteBudget(options.maxBytes);

    if (!Number.isInteger(options.from) || options.from < 0) {
      throw new LogAppendError('Read offset must be a non-negative integer');
    }

    const bounds = readBounds(this.#engine.sql, this.#channel, options.from);

    if (options.from < bounds.oldestOffset) {
      throw new LogTruncatedError(options.from, bounds.oldestOffset);
    }

    const capped = Math.min(limit, this.#maxBatchSize);

    const records = await this.#reader.readFrom(
      options.from,
      capped,
      bounds,
      options.maxBytes
    );

    const nextOffset =
      records.length === 0
        ? Math.max(options.from, bounds.nextOffset)
        : records[records.length - 1]!.offset + 1;

    return {
      records,
      nextOffset,
      lag: Math.max(0, bounds.nextOffset - nextOffset),
    };
  }

  /** The retained window. `oldestOffset` equals `nextOffset` when empty. */
  async bounds(): Promise<LogBounds> {
    return readBounds(this.#engine.sql, this.#channel);
  }

  /** Undefined until the consumer commits, so callers choose their own start. */
  async cursor(consumer: string): Promise<number | undefined> {
    assertUnicode(consumer);

    return readCursor(this.#engine.sql, this.#channel, consumer);
  }

  /** Records progress. Regressions are ignored, so a late commit cannot rewind. */
  async commit(consumer: string, offset: number): Promise<void> {
    assertUnicode(consumer);

    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new LogAppendError(
        'Commit offset must be a non-negative safe integer'
      );
    }

    commitCursor(this.#engine.sql, this.#channel, consumer, offset, Date.now());
  }

  async cursors(): Promise<Record<string, number>> {
    return Object.fromEntries(
      readCursors(this.#engine.sql, this.#channel).map((row) => [
        row.consumer,
        row.offset,
      ])
    );
  }

  /**
   * Enforces retention on the oldest records: with cold storage they are
   * flushed and stay readable through rehydration, without it they are
   * deleted. A cold write failure propagates with the records still in the
   * object, so configured storage cannot be skipped.
   *
   * Retention ignores cursors, as a log should: a consumer slower than
   * everything readable learns through `LogTruncatedError`.
   */
  async trim(): Promise<number> {
    if (!this.#retention) {
      return 0;
    }

    const pass = new RetentionPass(
      this.#engine,
      this.#channel,
      this.#maxBatchSize,
      this.#retention
    );

    if (!this.#cold) {
      return pass.deleteExpired();
    }

    return pass.flushExpired(this.#cold);
  }

  /**
   * Deletes the records below `offset` that the object still holds, oldest
   * first and at most `limit` of them, and returns how many. They are not
   * handed to cold storage.
   *
   * Retention removes records by age and size, whoever has read them. This is
   * for a caller that knows no consumer will read below `offset` again and
   * does not want to hold those records until retention reaches them. The
   * log does not check cursors: a read below the new floor truncates, and the
   * deduplication keys of the deleted records are free again.
   */
  async discardBefore(
    offset: number,
    limit = this.#maxBatchSize
  ): Promise<number> {
    if (!Number.isInteger(offset) || offset < 0) {
      throw new LogAppendError('Offset must be a non-negative integer');
    }

    assertPositiveInteger('limit', limit);

    return this.#engine.transactionSync((sql) =>
      discardBelow(sql, this.#channel, offset, limit)
    );
  }

  /**
   * Forgets flushed segments below an offset, matching whatever lifecycle rule
   * expires them externally. Reads below the new floor then truncate.
   */
  async forgetColdBefore(offset: number): Promise<number> {
    if (!Number.isInteger(offset) || offset < 0) {
      throw new LogAppendError('Offset must be a non-negative integer');
    }

    return forgetSegmentsBefore(this.#engine.sql, this.#channel, offset);
  }

  async lease(
    consumer: string,
    limit?: number,
    options: LogLeaseReadOptions = {}
  ): Promise<LogLease<Body> | undefined> {
    const leases = this.#requireLeases();
    const size = Math.min(limit ?? this.#maxBatchSize, this.#maxBatchSize);
    const { maxBytes } = options;
    assertPositiveInteger('limit', size);
    assertByteBudget(maxBytes);

    assertConsumer(consumer);
    assertUnicode(consumer);

    const sql = this.#engine.sql;

    // Bound retries if other pollers keep changing the selection during reads.
    for (let attempt = 0; attempt <= leases.maxParallelism; attempt += 1) {
      const selection = leases.select(sql, consumer);

      if (!selection) {
        return undefined;
      }

      if ('candidate' in selection) {
        const skip = (batchId: string) => {
          this.#engine.transactionSync(() => {
            this.#settle(consumer, batchId, 'skipped');
            leases.advanceCursor(this.#engine.sql, consumer);
          });
        };

        return leases.claimRedelivery(
          this.#engine,
          this.#reader,
          selection,
          skip
        );
      }

      const records = selection.coldRead
        ? // eslint-disable-next-line no-await-in-loop
          await this.#reader.rehydrate(selection.from, size, maxBytes)
        : this.#reader.readHot(selection.from, size, maxBytes);

      if (records.length === 0) {
        return undefined;
      }

      const claimed = leases.claim(this.#engine, selection, records);

      if (claimed) {
        return claimed;
      }
    }

    return undefined;
  }

  /**
   * Accepts a leased range and advances the cursor over every settled range
   * that forms an unbroken run from it, so parallel consumers commit without
   * skipping offsets another worker is still holding.
   */
  async ack(consumer: string, batchId: string): Promise<void> {
    const leases = this.#requireLeases();

    this.#engine.transactionSync(() => {
      this.#settle(consumer, batchId, 'acked');
      leases.advanceCursor(this.#engine.sql, consumer);
    });
  }

  /** Returns a leased range for redelivery under a fresh batch id. */
  async nack(consumer: string, batchId: string): Promise<void> {
    this.#requireLeases();
    this.#settle(consumer, batchId, 'pending');
  }

  async leases(consumer: string): Promise<LogLeaseRow[]> {
    this.#requireLeases();
    assertUnicode(consumer);

    return listLeases(this.#engine.sql, this.#channel, consumer);
  }

  #settle(
    consumer: string,
    batchId: string,
    state: 'acked' | 'pending' | 'skipped'
  ): void {
    assertUnicode(consumer);

    // Pending ranges are immediately claimable, so their expiry is in the past.
    const settled = settleLease(
      this.#engine.sql,
      this.#channel,
      consumer,
      batchId,
      state,
      state === 'pending' ? 0 : Date.now()
    );

    if (settled) {
      return;
    }

    throw new LogLeaseError(batchId);
  }

  #requireLeases(): LogLeases {
    if (!this.#leases) {
      throw new TypeError('Leases require the leases option');
    }

    return this.#leases;
  }

  /**
   * Backlog is the furthest-behind committed cursor, so routing can weigh
   * partitions by consumer lag. Without cursors there is no backlog to report.
   */
  async load(): Promise<LoadSnapshot> {
    const bounds = readBounds(this.#engine.sql, this.#channel);

    const slowest = readCursors(this.#engine.sql, this.#channel).reduce<
      number | undefined
    >(
      (lowest, row) =>
        lowest === undefined ? row.offset : Math.min(lowest, row.offset),
      undefined
    );

    return this.#routing.snapshot(
      slowest === undefined ? 0 : Math.max(0, bounds.nextOffset - slowest)
    );
  }
}

traceMethods(DurabilityLog.prototype, 'DurabilityLog');

// SQLite text bindings cannot round-trip lone UTF-16 surrogates.
const assertUnicode = (key: string): void => {
  if (/[\uD800-\uDFFF]/u.test(key)) {
    throw new LogAppendError('Log identifiers must be well-formed Unicode');
  }
};

const assertConsumer = (consumer: string): void => {
  if (!isNonEmptyString(consumer)) {
    throw new LogAppendError('Consumer must be a non-empty string');
  }
};

const assertByteBudget = (maxBytes: number | undefined): void => {
  if (maxBytes !== undefined) {
    assertPositiveInteger('maxBytes', maxBytes);
  }
};
