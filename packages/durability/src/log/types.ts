import type { RoutingLoad } from '../routing/load.js';
import type { SchedulerAttachment } from '../scheduler/index.js';

export type LogBounds = {
  /**
   * Lowest readable offset, counting flushed segments that can be rehydrated.
   * Equals `nextOffset` once nothing is readable.
   */
  oldestOffset: number;
  /** Lowest offset still held in the object rather than cold storage. */
  hotOffset: number;
  /** Offset the next appended record receives. */
  nextOffset: number;
};

export type LogAppendInput<Body = unknown> = {
  body: Body;
  /**
   * Appending the same key twice returns the first offset instead of a second
   * record. Deduplication lasts only while the original record is retained.
   */
  deduplicationKey?: string;
};

export type LogRecord<Body = unknown> = {
  offset: number;
  deduplicationKey: string;
  body: Body;
  appendedAt: number;
};

export type LogPage<Body = unknown> = {
  records: LogRecord<Body>[];
  /** Offset to read from next; commit this to acknowledge the page. */
  nextOffset: number;
  /** Records appended beyond this page. */
  lag: number;
};

export type LogReadOptions = {
  from: number;
  limit?: number;
  /**
   * Payload bytes the page may hold, counted as `retention.maxBytes` counts
   * them. The page stops before the record that would exceed it, but always
   * holds at least one record when any is available.
   */
  maxBytes?: number;
};

export type LogLeaseReadOptions = Pick<LogReadOptions, 'maxBytes'>;

/** One contiguous run of records leaving the object, oldest first. */
export type LogSegment<Body = unknown> = {
  /**
   * The log always supplies its channel. Optional for legacy callers that
   * construct segments themselves; omitted means `default`. Shared external
   * storage must include the channel in the location it writes to.
   */
  channel?: string;
  firstOffset: number;
  lastOffset: number;
  records: LogRecord<Body>[];
};

/**
 * Somewhere records live once they leave the object, usually R2. `write`
 * returns a locator the log stores, and `read` hands the segment back so a
 * lagging consumer can keep reading flushed offsets. Returning undefined from
 * `read` means the segment is gone for good, which surfaces as truncation.
 */
export type LogColdStorage<Body = unknown> = {
  write(segment: LogSegment<Body>): Promise<string>;
  read(locator: string): Promise<LogRecord<Body>[] | undefined>;
};

/** A claimed range of offsets, held until acked, nacked, or expired. */
export type LogLease<Body = unknown> = {
  /** Identifies this delivery. A redelivery of the same range gets a new one. */
  batchId: string;
  consumer: string;
  records: LogRecord<Body>[];
  firstOffset: number;
  lastOffset: number;
  /** One-based delivery attempt for this range. */
  attempt: number;
  expiresAt: number;
};

export type LogLeaseOptions = {
  /** Ranges one consumer may hold at once. Defaults to 1. */
  maxParallelism?: number;
  /** How long a claim is held before another worker may take it. */
  leaseMs?: number;
  /**
   * Attempts before a range is skipped instead of redelivered forever. Only
   * honoured together with `onPoison`: without somewhere to send the records,
   * blocking the consumer beats silently dropping them.
   */
  maxAttempts?: number;
  onPoison?: (lease: LogLease) => Promise<void>;
};

export type LogRetention = {
  maxAgeMs?: number;
  maxRecords?: number;
  /**
   * Payload bytes held in the object. Reaching it flushes the oldest records
   * to cold storage, or deletes them when no cold storage is configured.
   */
  maxBytes?: number;
};

export type DurabilityLogConfig<Body = unknown> = SchedulerAttachment & {
  /**
   * Partitions records, offsets, cursors, cold segments, and leases, so
   * several logs share one object without seeing each other. Defaults to
   * `default`; one instance per channel may attach to a scheduler.
   */
  channel?: string;
  /** Without retention the log grows until the object's storage limit. */
  retention?: LogRetention;
  cold?: LogColdStorage<Body>;
  /** Enables `lease`/`ack`/`nack`; plain `read`/`commit` needs no leases. */
  leases?: LogLeaseOptions;
  routing?: RoutingLoad;
  maxBatchSize?: number;
};
