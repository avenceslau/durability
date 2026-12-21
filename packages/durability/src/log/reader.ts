import type { Engine } from '../scheduler/index.js';
import { deserialize, serialize } from '../shared/serialization.js';
import { LogTruncatedError } from './errors.js';
import type { LogLeaseRow } from './leases/store.js';
import {
  readBounds,
  readRecords,
  takeWithinBytesIncludingFirst,
  utf8Bytes,
  type LogRecordRow,
} from './records.js';
import { findSegment } from './segments.js';
import type { LogBounds, LogColdStorage, LogRecord } from './types.js';

export type LeaseGap = { requestedOffset: number; oldestOffset: number };

export type LeaseRead<Body> =
  | { records: LogRecord<Body>[] }
  | { gap: LeaseGap };

export const decodeRecord = <Body>(row: LogRecordRow): LogRecord<Body> => {
  return {
    offset: row.offset,
    deduplicationKey: row.dedup_key,
    // SAFETY: append is the only writer of this channel's payloads, each
    // serialized from a Body.
    body: deserialize(row.payload) as Body,
    appendedAt: row.appended_at,
  };
};

export class LogReader<Body> {
  constructor(
    private readonly engine: Pick<Engine, 'sql'>,
    private readonly channel: string,
    private readonly cold: LogColdStorage<Body> | null,
    private readonly encoder: TextEncoder
  ) {}

  async readFrom(
    from: number,
    limit: number,
    bounds: LogBounds,
    maxBytes: number | null = null
  ): Promise<LogRecord<Body>[]> {
    if (from < bounds.hotOffset && from < bounds.nextOffset) {
      return this.rehydrate(from, limit, maxBytes);
    }

    return this.readHot(from, limit, maxBytes);
  }

  readHot(
    from: number,
    limit: number,
    maxBytes: number | null = null
  ): LogRecord<Body>[] {
    return readRecords(
      this.engine.sql,
      this.channel,
      from,
      limit,
      maxBytes
    ).map(decodeRecord<Body>);
  }

  /**
   * Cold reads cost a round trip to external storage and open input gates, so
   * they serve only consumers that fell behind the hot window.
   */
  async rehydrate(
    from: number,
    limit: number,
    maxBytes: number | null
  ): Promise<LogRecord<Body>[]> {
    const segment = findSegment(this.engine.sql, this.channel, from);

    const records =
      segment !== undefined && this.cold !== null
        ? await this.cold.read(segment.locator)
        : undefined;

    const page = records
      ?.filter((record) => record.offset >= from)
      .sort((left, right) => left.offset - right.offset)
      .slice(0, limit);

    if (
      !segment ||
      !page ||
      page.length !== Math.min(limit, segment.last_offset - from + 1) ||
      page.some((record, index) => record.offset !== from + index)
    ) {
      const after = segment ? segment.last_offset + 1 : from;
      const bounds = readBounds(this.engine.sql, this.channel, after);
      throw new LogTruncatedError(from, Math.max(after, bounds.oldestOffset));
    }

    if (maxBytes === null) {
      return page;
    }

    // Segments hold records rather than stored rows, so their size is measured the way append measured it.
    return takeWithinBytesIncludingFirst(
      page,
      (record) => utf8Bytes(this.encoder, serialize(record.body)),
      maxBytes
    );
  }

  async readLeasedRange(lease: LogLeaseRow): Promise<LeaseRead<Body>> {
    const records: LogRecord<Body>[] = [];
    let from = lease.first_offset;

    while (from <= lease.last_offset) {
      // The next page may have moved to cold storage during the previous read.
      const bounds = readBounds(this.engine.sql, this.channel, from);

      if (from < bounds.oldestOffset) {
        // Only a gap in the local index justifies dropping offsets. A failed
        // external read throws instead and leaves the entire range retryable.
        return {
          gap: { requestedOffset: from, oldestOffset: bounds.oldestOffset },
        };
      }

      const remaining = lease.last_offset - from + 1;
      // eslint-disable-next-line no-await-in-loop
      const page = await this.readFrom(from, remaining, bounds);

      if (page.length === 0 || page[0]!.offset !== from) {
        throw new LogTruncatedError(from, bounds.hotOffset);
      }

      records.push(...page);
      from += page.length;
    }

    return { records };
  }
}
