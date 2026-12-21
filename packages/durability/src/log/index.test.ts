import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DurabilityLog,
  LogLeaseError,
  LogTruncatedError,
  maxLogBytes,
} from '../index';
import type {
  LogColdStorage,
  LogLeaseOptions,
  LogRecord,
  LogSegment,
} from './index';
import { durabilityLogLeaseMigrations } from './migrations';
import { migrateCapability } from '../shared/migrations';
import { serialize } from '../shared/serialization';
import { contextFor, FakeStorage } from '../test-fakes';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const defined = <T>(lease: T | undefined): T => {
  if (lease === undefined) {
    throw new Error('Expected a lease');
  }

  return lease;
};

describe('log', () => {
  const fixture = (
    options: Partial<
      Pick<
        ConstructorParameters<typeof DurabilityLog<string>>[0],
        'retention' | 'cold' | 'maxBatchSize' | 'leases'
      >
    > = {}
  ) => {
    const storage = new FakeStorage();

    const log = new DurabilityLog<string>({
      context: { storage },
      ...options,
    });

    return { log, storage };
  };

  const offsetsOf = async (
    log: DurabilityLog<string>,
    bodies: string[]
  ): Promise<number[]> => {
    const result = await log.append(bodies.map((body) => ({ body })));

    if (!result.success) {
      throw new Error(`append rejected: ${result.error.message}`);
    }

    return result.value;
  };

  it('assigns contiguous offsets and reads them back in order', async () => {
    const { log } = fixture();
    expect(await offsetsOf(log, ['a', 'b'])).toEqual([0, 1]);
    expect(await offsetsOf(log, ['c'])).toEqual([2]);

    const page = await log.read({ from: 0 });
    expect(page.records.map((record) => record.body)).toEqual(['a', 'b', 'c']);
    expect(page.records.map((record) => record.offset)).toEqual([0, 1, 2]);
    expect(page).toMatchObject({ nextOffset: 3, lag: 0 });
    expect(await log.bounds()).toEqual({
      oldestOffset: 0,
      hotOffset: 0,
      nextOffset: 3,
    });
  });

  it('reports lag and resumes from the returned offset', async () => {
    const { log } = fixture();
    await offsetsOf(log, ['a', 'b', 'c', 'd']);

    const first = await log.read({ from: 0, limit: 2 });
    expect(first.records.map((record) => record.body)).toEqual(['a', 'b']);
    expect(first).toMatchObject({ nextOffset: 2, lag: 2 });

    const second = await log.read({ from: first.nextOffset, limit: 2 });
    expect(second.records.map((record) => record.body)).toEqual(['c', 'd']);
    expect(second).toMatchObject({ nextOffset: 4, lag: 0 });

    const empty = await log.read({ from: second.nextOffset });
    expect(empty).toMatchObject({ records: [], nextOffset: 4, lag: 0 });
  });

  it('retains records so independent consumers replay the same history', async () => {
    const { log } = fixture();
    await offsetsOf(log, ['a', 'b']);

    expect(await log.cursor('search')).toBeUndefined();
    await log.commit('search', 2);
    await log.commit('billing', 1);
    expect(await log.cursors()).toEqual({ billing: 1, search: 2 });

    // Acknowledgement does not consume: a late consumer still sees history.
    expect((await log.read({ from: 0 })).records).toHaveLength(2);
  });

  it('ignores cursor regressions so a late commit cannot rewind', async () => {
    const { log } = fixture();
    await offsetsOf(log, ['a', 'b', 'c']);
    await log.commit('search', 3);
    await log.commit('search', 1);
    expect(await log.cursor('search')).toBe(3);
  });

  it('reuses the offset of an already appended key', async () => {
    const { log } = fixture();

    const first = await log.append([
      { deduplicationKey: 'one', body: 'a' },
      { deduplicationKey: 'two', body: 'b' },
    ]);

    const repeat = await log.append([
      { deduplicationKey: 'two', body: 'b' },
      { deduplicationKey: 'three', body: 'c' },
    ]);

    expect(first).toMatchObject({ success: true, value: [0, 1] });
    expect(repeat).toMatchObject({ success: true, value: [1, 2] });

    const page = await log.read({ from: 0 });
    expect(page.records.map((record) => record.deduplicationKey)).toEqual([
      'one',
      'two',
      'three',
    ]);
  });

  it('shares one offset between duplicate keys in a single batch', async () => {
    const { log } = fixture();

    const result = await log.append([
      { deduplicationKey: 'same', body: 'a' },
      { deduplicationKey: 'same', body: 'a' },
    ]);

    expect(result).toMatchObject({ success: true, value: [0, 0] });
    expect((await log.read({ from: 0 })).records).toHaveLength(1);
    expect(await log.bounds()).toEqual({
      oldestOffset: 0,
      hotOffset: 0,
      nextOffset: 1,
    });
  });

  it('rejects malformed channel and consumer names before they alias SQLite keys', async () => {
    const { log, storage } = fixture();
    expect(
      () =>
        new DurabilityLog({
          context: contextFor(storage),
          channel: '\ud800',
        })
    ).toThrow(/Unicode/);
    await expect(log.commit('\ud800', 1)).rejects.toThrow(/Unicode/);
    expect(await log.cursor('\ufffd')).toBeUndefined();
  });

  it('never reserves two offsets for keys SQLite encodes identically', async () => {
    const { log } = fixture();

    const rejectedBatch = await log.append([
      { deduplicationKey: '\ud800', body: 'a' },
      { deduplicationKey: '\ufffd', body: 'b' },
    ]);

    expect(rejectedBatch).toMatchObject({ success: false });
    expect((await log.read({ from: 0 })).records).toHaveLength(0);
    expect(await offsetsOf(log, ['next'])).toEqual([0]);
  });

  it('rejects an unsafe cursor before it can break reads and load', async () => {
    const { log } = fixture();
    await log.commit('search', 1);
    await expect(log.commit('search', 2 ** 53)).rejects.toThrow(/safe integer/);
    expect(await log.cursor('search')).toBe(1);
    await log.load();
  });

  it('rejects definite input errors without throwing', async () => {
    const { log } = fixture({ maxBatchSize: 2 });
    expect(await log.append([])).toMatchObject({
      success: false,
      error: { name: 'LogAppendError' },
    });
    expect(
      await log.append([{ body: 'a' }, { body: 'b' }, { body: 'c' }])
    ).toMatchObject({ success: false, error: { name: 'LogAppendError' } });
    expect(await log.bounds()).toEqual({
      oldestOffset: 0,
      hotOffset: 0,
      nextOffset: 0,
    });
  });

  it('trims by age and reports the surviving window', async () => {
    const { log } = fixture({ retention: { maxAgeMs: 60_000 } });
    await offsetsOf(log, ['a', 'b']);
    vi.advanceTimersByTime(90_000);
    await offsetsOf(log, ['c']);

    expect(await log.trim()).toBe(2);
    expect(await log.bounds()).toEqual({
      oldestOffset: 2,
      hotOffset: 2,
      nextOffset: 3,
    });
    expect((await log.read({ from: 2 })).records.map((r) => r.body)).toEqual([
      'c',
    ]);
  });

  it('trims by record count, oldest first', async () => {
    const { log } = fixture({ retention: { maxRecords: 2 } });
    await offsetsOf(log, ['a', 'b', 'c', 'd']);
    expect(await log.trim()).toBe(2);
    expect((await log.read({ from: 2 })).records.map((r) => r.body)).toEqual([
      'c',
      'd',
    ]);
  });

  it('tells a consumer that fell behind retention that it lost records', async () => {
    const { log } = fixture({ retention: { maxRecords: 1 } });
    await offsetsOf(log, ['a', 'b']);
    await log.trim();

    await expect(log.read({ from: 0 })).rejects.toThrow(LogTruncatedError);
    await expect(log.read({ from: 0 })).rejects.toThrow(
      /oldest retained offset is 1/
    );
    expect((await log.read({ from: 1 })).records).toHaveLength(1);
  });

  it('flushes expiring records before deleting them', async () => {
    const archived: LogRecord<string>[] = [];

    const { log } = fixture({
      retention: { maxRecords: 1 },
      cold: {
        write: async ({ records, firstOffset }) => {
          archived.push(...records);

          return `segment-${firstOffset}`;
        },
        read: async () => undefined,
      },
    });

    await offsetsOf(log, ['a', 'b', 'c']);
    expect(await log.trim()).toBe(2);
    expect(archived.map((record) => [record.offset, record.body])).toEqual([
      [0, 'a'],
      [1, 'b'],
    ]);
  });

  it('retains records when the cold write fails', async () => {
    const { log } = fixture({
      retention: { maxRecords: 1 },
      cold: {
        write: async () => {
          throw new Error('cold storage unavailable');
        },
        read: async () => undefined,
      },
    });

    await offsetsOf(log, ['a', 'b']);
    await expect(log.trim()).rejects.toThrow('cold storage unavailable');
    expect(await log.bounds()).toEqual({
      oldestOffset: 0,
      hotOffset: 0,
      nextOffset: 2,
    });
  });

  it('archives each expiring record exactly once past a delete batch', async () => {
    const archived: number[] = [];

    const { log } = fixture({
      retention: { maxRecords: 1 },
      cold: {
        write: async ({ records, firstOffset, lastOffset }) => {
          expect(records.map((record) => record.offset)).toEqual(
            records.map((_, index) => firstOffset + index)
          );
          expect(records[records.length - 1]?.offset).toBe(lastOffset);
          archived.push(...records.map((record) => record.offset));

          return `segment-${firstOffset}`;
        },
        read: async () => undefined,
      },
    });

    // More records than one backend delete call accepts, so a backend that
    // silently truncated the trim would re-archive the remainder.
    for (let batch = 0; batch < 6; batch += 1) {
      // eslint-disable-next-line no-await-in-loop
      await offsetsOf(log, ['a', 'b', 'c', 'd', 'e']);
    }

    expect(await log.trim()).toBe(29);
    expect(archived).toHaveLength(29);
    expect(new Set(archived).size).toBe(29);
    // Flushed records stay readable, so only the hot window advanced.
    expect(await log.bounds()).toEqual({
      oldestOffset: 0,
      hotOffset: 29,
      nextOffset: 30,
    });
  });

  it('keeps everything without retention configured', async () => {
    const { log } = fixture();
    await offsetsOf(log, ['a', 'b']);
    expect(await log.trim()).toBe(0);
    expect((await log.read({ from: 0 })).records).toHaveLength(2);
  });

  /** Records what was flushed and hands it back, like an R2 bucket would. */
  const coldStore = (): LogColdStorage<string> & {
    segments: Map<string, LogRecord<string>[]>;
  } => {
    const segments = new Map<string, LogRecord<string>[]>();

    return {
      segments,
      write: async ({ records, firstOffset }) => {
        const locator = `segment-${firstOffset}`;
        segments.set(locator, records);

        return locator;
      },
      read: async (locator) => segments.get(locator),
    };
  };

  it('does not publish an in-flight segment after a partial discard', async () => {
    const cold = coldStore();
    const { log } = fixture({ cold, retention: { maxRecords: 1 } });
    await offsetsOf(log, ['a', 'b', 'c']);
    const flushing = log.trim();
    expect(await log.discardBefore(1)).toBe(1);
    expect(await flushing).toBe(0);
    await expect(log.read({ from: 0 })).rejects.toThrow(LogTruncatedError);
    expect(await log.trim()).toBe(1);
    expect((await log.read({ from: 1 })).records[0]?.body).toBe('b');
  });

  const logWithColdHead = async (leases: LogLeaseOptions = {}) => {
    const cold = coldStore();
    const { log } = fixture({ cold, retention: { maxRecords: 1 }, leases });
    await offsetsOf(log, ['a', 'b']);
    await log.trim();

    return { log, cold };
  };

  const partiallyFlushedRetry = async (maxRecords: number) => {
    const cold = coldStore();
    const options = { cold, retention: { maxRecords }, leases: {} };
    const { log, storage } = fixture(options);
    await offsetsOf(log, ['a', 'b', 'c']);
    const first = defined(await log.lease('search'));
    await log.nack('search', first.batchId);
    await log.trim();

    return { log, cold, storage, options };
  };

  it('reports the next retained segment after a discard gap and advances across it', async () => {
    const { log } = await logWithColdHead();
    await log.discardBefore(2);
    await offsetsOf(log, ['c', 'd']);
    await log.trim();

    await expect(log.read({ from: 1 })).rejects.toMatchObject({
      requestedOffset: 1,
      oldestOffset: 2,
    });
    const first = defined(await log.lease('search'));
    await log.ack('search', first.batchId);
    const next = defined(await log.lease('search'));
    expect(next.firstOffset).toBe(2);
    await log.ack('search', next.batchId);
    expect(await log.cursor('search')).toBe(3);
  });

  it('redelivers both retained sides of a discard gap without exceeding parallelism', async () => {
    const { log, storage, options } = await partiallyFlushedRetry(2);
    await log.discardBefore(2);

    await expect(log.lease('search')).rejects.toThrow(LogTruncatedError);

    const recovered = new DurabilityLog<string>({
      context: contextFor(storage),
      ...options,
    });

    const prefix = defined(await recovered.lease('search'));
    expect(prefix.records.map(({ offset }) => offset)).toEqual([0]);
    expect(await recovered.lease('search')).toBeUndefined();
    await recovered.ack('search', prefix.batchId);
    const suffix = defined(await recovered.lease('search'));
    expect(suffix.records.map(({ offset }) => offset)).toEqual([2]);
    await recovered.ack('search', suffix.batchId);
    expect(await recovered.cursor('search')).toBe(3);
  });

  it('refreshes the hot boundary while redelivering across a concurrent flush', async () => {
    const { log } = await partiallyFlushedRetry(2);
    await offsetsOf(log, ['d']);
    const flushing = log.trim();
    const retry = log.lease('search');
    await flushing;
    expect((await retry)?.records.map(({ offset }) => offset)).toEqual([
      0, 1, 2,
    ]);
  });

  it('does not return a superseded lease after a slow cold read', async () => {
    const { log } = await logWithColdHead({ leaseMs: 100 });
    const initial = log.lease('search');
    vi.advanceTimersByTime(101);
    const first = defined(await initial);
    expect(first.expiresAt).toBe(Date.now() + 100);
    await log.nack('search', first.batchId);
    const slow = log.lease('search');
    vi.advanceTimersByTime(101);
    const newer = log.lease('search');
    expect(await slow).toBeUndefined();
    const current = defined(await newer);
    await expect(log.nack('search', first.batchId)).rejects.toThrow(
      LogLeaseError
    );
    await log.ack('search', current.batchId);
    expect(await log.cursor('search')).toBe(1);
  });

  it('backs off when a superseded cold read fails after replacement', async () => {
    const { log, cold } = await logWithColdHead({ leaseMs: 100 });
    const first = defined(await log.lease('search'));
    await log.nack('search', first.batchId);

    let fail!: (error: Error) => void;

    const delayed = new Promise<LogRecord<string>[]>((_, reject) => {
      fail = reject;
    });

    vi.spyOn(cold, 'read').mockReturnValueOnce(delayed);
    const slow = log.lease('search');
    vi.advanceTimersByTime(101);
    const current = defined(await log.lease('search'));
    fail(new Error('offline'));
    await expect(slow).resolves.toBeUndefined();
    await log.ack('search', current.batchId);
    expect(await log.cursor('search')).toBe(1);
  });

  it('does not renew an expired read when split ranges filled both slots', async () => {
    const cold = coldStore();

    const { log } = fixture({
      cold,
      retention: { maxRecords: 3 },
      leases: { leaseMs: 100, maxParallelism: 2 },
    });

    await offsetsOf(log, ['a', 'b', 'c', 'd']);
    const first = defined(await log.lease('search', 3));
    const last = defined(await log.lease('search', 1));
    await log.trim();
    await log.discardBefore(2);
    await offsetsOf(log, ['e', 'f', 'g']);
    await log.trim();
    await log.nack('search', last.batchId);
    let release!: () => void;

    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const read = cold.read;
    vi.spyOn(cold, 'read').mockImplementationOnce(async (locator) => {
      await gate;

      return read(locator);
    });
    const slow = log.lease('search');
    await log.nack('search', first.batchId);
    await expect(log.lease('search')).rejects.toThrow(LogTruncatedError);
    vi.advanceTimersByTime(101);
    expect((await log.lease('search'))?.firstOffset).toBe(0);
    expect((await log.lease('search'))?.firstOffset).toBe(2);
    release();
    expect(await slow).toBeUndefined();
  });

  it('does not allocate below a cursor committed while a cold read was pending', async () => {
    const { log } = await logWithColdHead();
    const reading = log.lease('search');
    await log.commit('search', 1);
    expect((await reading)?.firstOffset).toBe(1);
  });

  it('never acknowledges a short cold segment as a complete range', async () => {
    const { log, cold } = await partiallyFlushedRetry(1);
    const records = defined(cold.segments.get('segment-0'));
    vi.spyOn(cold, 'read').mockResolvedValueOnce(records.slice(1));
    await expect(log.lease('search')).rejects.toThrow(LogTruncatedError);
    const retry = defined(await log.lease('search'));
    expect(retry.records.map(({ offset }) => offset)).toEqual([0, 1, 2]);
  });

  it('keeps later segments reachable when an indexed object is missing', async () => {
    const cold = coldStore();
    const { log } = fixture({ cold, retention: { maxRecords: 1 } });
    await offsetsOf(log, ['a', 'b']);
    await log.trim();
    await offsetsOf(log, ['c']);
    await log.trim();
    cold.segments.delete('segment-0');
    await expect(log.read({ from: 0 })).rejects.toMatchObject({
      requestedOffset: 0,
      oldestOffset: 1,
    });
  });

  it('does not count a failed cold read as another processing attempt', async () => {
    const { log, cold } = await logWithColdHead({
      maxAttempts: 2,
      onPoison: vi.fn(),
    });

    const first = defined(await log.lease('search'));
    await log.nack('search', first.batchId);
    vi.spyOn(cold, 'read').mockRejectedValueOnce(new Error('offline'));
    await expect(log.lease('search')).rejects.toThrow('offline');
    expect(await log.lease('search')).toMatchObject({
      attempt: 2,
      firstOffset: 0,
    });
  });

  it('keeps records at exactly maxBytes and trims only the excess', async () => {
    const maxBytes = new TextEncoder().encode(serialize('a')).byteLength * 2;
    const { log } = fixture({ retention: { maxBytes } });

    await offsetsOf(log, ['a', 'b']);
    expect(await log.trim()).toBe(0);
    expect((await log.bounds()).oldestOffset).toBe(0);

    await offsetsOf(log, ['c']);
    expect(await log.trim()).toBe(1);
    expect((await log.bounds()).oldestOffset).toBe(1);
  });

  it('flushes by byte budget and keeps flushed offsets readable', async () => {
    const cold = coldStore();
    // Each serialized record is a handful of bytes, so a tiny budget forces
    // a flush after the first few appends.
    const { log } = fixture({ retention: { maxBytes: 12 }, cold });
    await offsetsOf(log, ['aaa', 'bbb', 'ccc', 'ddd']);

    expect(await log.trim()).toBeGreaterThan(0);
    const bounds = await log.bounds();
    expect(bounds.oldestOffset).toBe(0);
    expect(bounds.hotOffset).toBeGreaterThan(0);
    expect(cold.segments.size).toBeGreaterThan(0);

    // Reading below the hot window rehydrates instead of failing.
    const page = await log.read({ from: 0 });
    expect(page.records[0]).toMatchObject({ offset: 0, body: 'aaa' });
  });

  it('rehydrates a flushed page and resumes into hot records', async () => {
    const cold = coldStore();
    const { log } = fixture({ retention: { maxRecords: 1 }, cold });
    await offsetsOf(log, ['a', 'b', 'c']);
    expect(await log.trim()).toBe(2);

    const flushed = await log.read({ from: 0, limit: 2 });
    expect(flushed.records.map((record) => record.body)).toEqual(['a', 'b']);
    expect(flushed.nextOffset).toBe(2);

    const hot = await log.read({ from: flushed.nextOffset });
    expect(hot.records.map((record) => record.body)).toEqual(['c']);
    expect(hot.lag).toBe(0);
  });

  it('truncates once flushed segments are forgotten', async () => {
    const cold = coldStore();
    const { log } = fixture({ retention: { maxRecords: 1 }, cold });
    await offsetsOf(log, ['a', 'b']);
    await log.trim();
    expect((await log.read({ from: 0 })).records).toHaveLength(1);

    expect(await log.forgetColdBefore(1)).toBe(1);
    await expect(log.read({ from: 0 })).rejects.toThrow(LogTruncatedError);
  });

  it('discards records below an offset without flushing them', async () => {
    const cold = coldStore();
    const { log } = fixture({ retention: { maxRecords: 100 }, cold });
    await offsetsOf(log, ['a', 'b', 'c', 'd']);

    // At most `limit` leave in one call, oldest first.
    expect(await log.discardBefore(3, 2)).toBe(2);
    expect(await log.discardBefore(3)).toBe(1);
    expect(await log.discardBefore(3)).toBe(0);
    expect(cold.segments.size).toBe(0);
    expect(await log.bounds()).toEqual({
      oldestOffset: 3,
      hotOffset: 3,
      nextOffset: 4,
    });
    await expect(log.read({ from: 0 })).rejects.toThrow(LogTruncatedError);
    expect(
      (await log.read({ from: 3 })).records.map(({ body }) => body)
    ).toEqual(['d']);

    // An offset past the end discards what is held and nothing more.
    expect(await log.discardBefore(10)).toBe(1);
    expect(await offsetsOf(log, ['e'])).toEqual([4]);
  });

  it('accepts a deduplication key again once its record was discarded', async () => {
    const { log } = fixture();
    const send = () => log.append({ body: 'a', deduplicationKey: 'once' });
    await send();
    expect(await send()).toMatchObject({ success: true, value: [0] });

    await log.discardBefore(1);
    expect(await send()).toMatchObject({ success: true, value: [1] });
  });

  it('truncates when cold storage lost a segment it indexed', async () => {
    const cold = coldStore();
    const { log } = fixture({ retention: { maxRecords: 1 }, cold });
    await offsetsOf(log, ['a', 'b']);
    await log.trim();
    cold.segments.clear();
    await expect(log.read({ from: 0 })).rejects.toThrow(LogTruncatedError);
  });

  it('deletes rather than flushes without cold storage', async () => {
    const { log } = fixture({ retention: { maxBytes: 8 } });
    await offsetsOf(log, ['aaaa', 'bbbb', 'cccc']);
    expect(await log.trim()).toBeGreaterThan(0);
    const bounds = await log.bounds();
    expect(bounds.oldestOffset).toBe(bounds.hotOffset);
    await expect(log.read({ from: 0 })).rejects.toThrow(LogTruncatedError);
  });

  it('rejects a byte budget above the per-object cap', () => {
    expect(() => fixture({ retention: { maxBytes: maxLogBytes + 1 } })).toThrow(
      /maxBytes/
    );
  });

  it('handles many flushed segments', async () => {
    const cold = coldStore();

    // One record per segment.
    const { log } = fixture({
      maxBatchSize: 1,
      retention: { maxRecords: 1 },
      cold,
    });

    for (let index = 0; index < 150; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      await offsetsOf(log, [`v${index}`]);
      // eslint-disable-next-line no-await-in-loop
      await log.trim();
    }

    expect(cold.segments.size).toBe(149);
    expect((await log.read({ from: 0 })).records[0]).toMatchObject({
      offset: 0,
      body: 'v0',
    });
    expect((await log.read({ from: 140 })).records[0]).toMatchObject({
      offset: 140,
      body: 'v140',
    });
    expect(await log.forgetColdBefore(149)).toBe(149);
    await expect(log.read({ from: 0 })).rejects.toThrow(LogTruncatedError);
  });

  /** Keys segments by first offset and refuses to overwrite, as the README advises. */
  const refusingColdStore = (): LogColdStorage<string> & {
    written: Array<[number, number]>;
  } => {
    const segments = new Map<string, LogRecord<string>[]>();
    const written: Array<[number, number]> = [];

    return {
      written,
      write: async ({ records, firstOffset, lastOffset }) => {
        written.push([firstOffset, lastOffset]);
        const locator = `segment-${firstOffset}`;

        if (!segments.has(locator)) {
          segments.set(locator, records);
        }

        return locator;
      },
      read: async (locator) => segments.get(locator),
    };
  };

  const readableOffsets = async (
    log: DurabilityLog<string>
  ): Promise<number[]> => {
    const { nextOffset } = await log.bounds();
    const offsets: number[] = [];

    for (let from = 0; from < nextOffset; ) {
      // eslint-disable-next-line no-await-in-loop
      const page = await log.read({ from });
      offsets.push(...page.records.map((record) => record.offset));
      from = page.nextOffset;
    }

    return offsets;
  };

  it('retries a failed cold write over the same range after more appends', async () => {
    const storage = new FakeStorage();
    const store = refusingColdStore();
    let failing = true;

    const cold: LogColdStorage<string> = {
      write: async (segment) => {
        if (failing) {
          store.written.push([segment.firstOffset, segment.lastOffset]);
          throw new Error('cold storage unavailable');
        }

        return store.write(segment);
      },
      read: store.read,
    };

    const options = { retention: { maxRecords: 1 }, cold };

    const before = new DurabilityLog<string>({
      context: contextFor(storage),
      ...options,
    });

    await offsetsOf(before, ['a', 'b']);
    await expect(before.trim()).rejects.toThrow('cold storage unavailable');

    const after = new DurabilityLog<string>({
      context: contextFor(storage),
      ...options,
    });

    await offsetsOf(after, ['c', 'd']);
    failing = false;
    expect(await after.trim()).toBe(3);
    expect(store.written).toEqual([
      [0, 0],
      [0, 0],
      [1, 2],
    ]);
    expect(await readableOffsets(after)).toEqual([0, 1, 2, 3]);
  });

  it('keeps every record readable when a retried write finds its segment already stored', async () => {
    const store = refusingColdStore();
    let shouldLoseResponse = true;

    const { log } = fixture({
      retention: { maxRecords: 1 },
      cold: {
        write: async (segment) => {
          const locator = await store.write(segment);

          if (shouldLoseResponse) {
            shouldLoseResponse = false;
            throw new Error('response lost');
          }

          return locator;
        },
        read: store.read,
      },
    });

    await offsetsOf(log, ['a', 'b']);
    await expect(log.trim()).rejects.toThrow('response lost');

    await offsetsOf(log, ['c', 'd']);
    expect(await log.trim()).toBe(3);
    expect(store.written).toEqual([
      [0, 0],
      [0, 0],
      [1, 2],
    ]);
    expect(await log.bounds()).toEqual({
      oldestOffset: 0,
      hotOffset: 3,
      nextOffset: 4,
    });
    expect(await readableOffsets(log)).toEqual([0, 1, 2, 3]);
  });

  it('expires by age as of the start of the trim, not records appended during it', async () => {
    const written: number[] = [];

    const { log } = fixture({
      maxBatchSize: 1,
      retention: { maxAgeMs: 1 },
      cold: {
        write: async ({ firstOffset }) => {
          written.push(firstOffset);

          if (written.length > 3) {
            throw new Error('trim kept flushing records appended during it');
          }

          await offsetsOf(log, [`during-${firstOffset}`]);
          vi.advanceTimersByTime(2);

          return `segment-${firstOffset}`;
        },
        read: async () => undefined,
      },
    });

    await offsetsOf(log, ['a']);
    vi.advanceTimersByTime(2);

    expect(await log.trim()).toBe(1);
    expect(written).toEqual([0]);
  });

  it('flushes the same range when a second trim starts during a cold write', async () => {
    const store = refusingColdStore();
    let releaseFirstWrite!: () => void;

    const firstWriteReleased = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });

    const { log, storage } = fixture({
      retention: { maxRecords: 1 },
      cold: {
        write: async (segment) => {
          const locator = await store.write(segment);

          if (store.written.length === 1) {
            await firstWriteReleased;
          }

          return locator;
        },
        read: store.read,
      },
    });

    await offsetsOf(log, ['a', 'b']);
    const first = log.trim();
    await offsetsOf(log, ['c', 'd']);
    const removedBySecond = await log.trim();
    releaseFirstWrite();
    const removedByFirst = await first;

    expect(store.written).toEqual([
      [0, 0],
      [0, 0],
      [1, 2],
    ]);
    expect(removedByFirst + removedBySecond).toBe(3);
    expect(
      storage.sql
        .exec(
          'SELECT first_offset, last_offset FROM durability_log_segments ORDER BY first_offset'
        )
        .toArray()
    ).toEqual([
      { first_offset: 0, last_offset: 0 },
      { first_offset: 1, last_offset: 2 },
    ]);
    expect(await readableOffsets(log)).toEqual([0, 1, 2, 3]);
  });

  it('drops a pending range whose records were deleted without cold storage', async () => {
    const storage = new FakeStorage();
    const store = refusingColdStore();
    const retention = { maxRecords: 1 };

    const failing = new DurabilityLog<string>({
      context: contextFor(storage),
      retention,
      cold: {
        write: async () => {
          throw new Error('cold storage unavailable');
        },
        read: async () => undefined,
      },
    });

    await offsetsOf(failing, ['a', 'b']);
    await expect(failing.trim()).rejects.toThrow('cold storage unavailable');

    const withoutCold = new DurabilityLog<string>({
      context: contextFor(storage),
      retention,
    });

    expect(await withoutCold.trim()).toBe(1);

    const withCold = new DurabilityLog<string>({
      context: contextFor(storage),
      retention,
      cold: store,
    });

    await offsetsOf(withCold, ['c']);
    expect(await withCold.trim()).toBe(1);
    expect(store.written).toEqual([[1, 1]]);
  });

  it('finishes deleting records an earlier version indexed but did not delete', async () => {
    const cold = coldStore();
    const { log, storage } = fixture({ retention: { maxRecords: 1 }, cold });
    await offsetsOf(log, ['a', 'b', 'c']);
    // Earlier versions indexed a segment outside the transaction that deleted
    // its records, so a crash in between left both.
    cold.segments.set(
      'segment-0',
      (await log.read({ from: 0, limit: 2 })).records
    );
    storage.sql.exec(
      `INSERT INTO durability_log_segments
         (channel, first_offset, last_offset, locator, bytes, flushed_at)
       VALUES ('default', 0, 1, 'segment-0', 2, 0)`
    );
    const write = vi.spyOn(cold, 'write');

    expect(await log.trim()).toBe(2);
    expect(write).not.toHaveBeenCalled();
    expect(await log.bounds()).toEqual({
      oldestOffset: 0,
      hotOffset: 2,
      nextOffset: 3,
    });
    expect(
      (await log.read({ from: 0 })).records.map((record) => record.body)
    ).toEqual(['a', 'b']);
  });

  it('never hands the same offsets to two concurrent consumers', async () => {
    const { log } = fixture({ leases: {} });
    await offsetsOf(log, ['a', 'b', 'c', 'd']);

    const first = await log.lease('search', 2);
    // A second poller of the same consumer gets nothing while the first
    // holds its range: this is the double-processing that plain reads allow.
    expect(await log.lease('search', 2)).toBeUndefined();
    expect(first?.records.map((record) => record.body)).toEqual(['a', 'b']);

    await log.ack('search', first!.batchId);
    const second = await log.lease('search', 2);
    expect(second?.records.map((record) => record.body)).toEqual(['c', 'd']);
    expect(second?.batchId).not.toBe(first?.batchId);
  });

  it('hands different ranges to parallel workers and commits in order', async () => {
    const { log } = fixture({ leases: { maxParallelism: 2 } });
    await offsetsOf(log, ['a', 'b', 'c']);

    const first = await log.lease('search', 1);
    const second = await log.lease('search', 1);
    expect(first?.firstOffset).toBe(0);
    expect(second?.firstOffset).toBe(1);
    expect(await log.lease('search', 1)).toBeUndefined();

    // The later range finishing first must not commit past the earlier one.
    await log.ack('search', second!.batchId);
    expect(await log.cursor('search')).toBeUndefined();

    await log.ack('search', first!.batchId);
    expect(await log.cursor('search')).toBe(2);
  });

  it('hands one range to overlapping lease calls at the parallelism limit', async () => {
    const { log } = fixture({ leases: {} });
    await offsetsOf(log, ['a', 'b', 'c', 'd']);

    const leases = await Promise.all([
      log.lease('search', 1),
      log.lease('search', 2),
    ]);

    expect(leases.map((lease) => lease?.firstOffset)).toEqual([0, undefined]);
    expect(await log.leases('search')).toMatchObject([
      { first_offset: 0, last_offset: 0, state: 'active' },
    ]);
  });

  it('hands distinct ranges to overlapping lease calls that read cold storage', async () => {
    const cold = coldStore();

    const { log } = fixture({
      retention: { maxRecords: 1 },
      cold,
      leases: { maxParallelism: 3 },
    });

    await offsetsOf(log, ['a', 'b', 'c']);
    await log.trim();

    const leases = await Promise.all([
      log.lease('search', 1),
      log.lease('search', 1),
      log.lease('search', 1),
      log.lease('search', 1),
    ]);

    expect(leases.map((lease) => lease?.records[0]?.body)).toEqual([
      'a',
      'b',
      'c',
      undefined,
    ]);
  });

  it('redelivers a nacked range under a fresh batch id', async () => {
    const { log } = fixture({ leases: {} });
    await offsetsOf(log, ['a', 'b']);

    const first = await log.lease('search', 1);
    await log.nack('search', first!.batchId);
    const retry = await log.lease('search', 1);
    expect(retry).toMatchObject({ firstOffset: 0, attempt: 2 });
    expect(retry?.batchId).not.toBe(first?.batchId);
    expect(retry?.records.map((record) => record.body)).toEqual(['a']);
  });

  it('reclaims a range whose lease expired', async () => {
    const { log } = fixture({ leases: { leaseMs: 1_000 } });
    await offsetsOf(log, ['a']);

    const held = await log.lease('search', 1);
    expect(await log.lease('search', 1)).toBeUndefined();

    vi.advanceTimersByTime(1_001);
    const stolen = await log.lease('search', 1);
    expect(stolen).toMatchObject({ firstOffset: 0, attempt: 2 });

    // The original holder was fenced, so its ack cannot commit the range.
    await expect(log.ack('search', held!.batchId)).rejects.toThrow(
      LogLeaseError
    );
    await log.ack('search', stolen!.batchId);
    expect(await log.cursor('search')).toBe(1);
  });

  it('drops trimmed offsets from a range awaiting redelivery instead of wedging the consumer', async () => {
    const { log } = fixture({
      retention: { maxRecords: 3 },
      leases: { leaseMs: 1_000, maxParallelism: 2 },
    });

    await offsetsOf(log, ['a', 'b', 'c', 'd']);
    const whole = await log.lease('search', 2);
    const straddling = await log.lease('search', 2);
    expect(whole).toMatchObject({ firstOffset: 0, lastOffset: 1 });
    expect(straddling).toMatchObject({ firstOffset: 2, lastOffset: 3 });
    await log.nack('search', whole!.batchId);
    await log.nack('search', straddling!.batchId);

    // Retention trims 0..2 before either range is redelivered.
    await offsetsOf(log, ['e', 'f']);
    await log.trim();
    expect(await log.bounds()).toMatchObject({ oldestOffset: 3 });

    // Each lost range is reported once, then the consumer moves on.
    await expect(log.lease('search')).rejects.toThrow(LogTruncatedError);
    await expect(log.lease('search')).rejects.toThrow(LogTruncatedError);
    const retained = await log.lease('search');
    expect(retained).toMatchObject({
      firstOffset: 3,
      lastOffset: 3,
      attempt: 2,
    });
    expect(retained!.records.map((record) => record.body)).toEqual(['d']);
    await log.ack('search', retained!.batchId);
    const rest = await log.lease('search');
    expect(rest!.records.map((record) => record.body)).toEqual(['e', 'f']);
    await log.ack('search', rest!.batchId);
    expect(await log.cursor('search')).toBe(6);
  });

  it('moves the cursor past offsets trimmed before they were ever leased', async () => {
    const { log } = fixture({ retention: { maxRecords: 2 }, leases: {} });

    const first = await (async () => {
      await offsetsOf(log, ['a']);

      return log.lease('search');
    })();

    await log.ack('search', first!.batchId);
    expect(await log.cursor('search')).toBe(1);

    await offsetsOf(log, ['b', 'c', 'd', 'e']);
    await log.trim();
    expect(await log.bounds()).toMatchObject({ oldestOffset: 3 });

    const next = await log.lease('search');
    expect(next).toMatchObject({ firstOffset: 3, lastOffset: 4 });
    await log.ack('search', next!.batchId);
    expect(await log.cursor('search')).toBe(5);
  });

  it('redelivers a whole range that retention flushed partly to cold storage', async () => {
    const segments = new Map<string, LogRecord<string>[]>();

    const cold: LogColdStorage<string> = {
      write: async (segment) => {
        const locator = `s${segments.size}`;
        segments.set(locator, segment.records);

        return locator;
      },
      read: async (locator) => segments.get(locator),
    };

    const { log } = fixture({
      cold,
      retention: { maxRecords: 3 },
      leases: { leaseMs: 1_000 },
    });

    await offsetsOf(log, ['a', 'b', 'c', 'd']);
    const first = await log.lease('search', 4);
    await log.nack('search', first!.batchId);

    // Two flushes split the range over two segments and the hot window.
    await offsetsOf(log, ['e']);
    await log.trim();
    await offsetsOf(log, ['f']);
    await log.trim();
    expect(await log.bounds()).toMatchObject({ oldestOffset: 0, hotOffset: 3 });

    const again = await log.lease('search');
    expect(again).toMatchObject({ firstOffset: 0, lastOffset: 3, attempt: 2 });
    expect(again!.records.map((record) => record.body)).toEqual([
      'a',
      'b',
      'c',
      'd',
    ]);
  });

  it('advances the cursor over an acked range that retention partly trimmed', async () => {
    const { log } = fixture({ retention: { maxRecords: 3 }, leases: {} });
    await offsetsOf(log, ['a', 'b', 'c', 'd']);
    const straddling = await log.lease('search', 3);
    expect(straddling).toMatchObject({ firstOffset: 0, lastOffset: 2 });

    // Retention trims 0..1 while the range is held; the holder still acks it.
    await offsetsOf(log, ['e']);
    await log.trim();
    expect(await log.bounds()).toMatchObject({ oldestOffset: 2 });
    await log.ack('search', straddling!.batchId);
    expect(await log.cursor('search')).toBe(3);

    const rest = await log.lease('search');
    expect(rest).toMatchObject({ firstOffset: 3, lastOffset: 4 });
    await log.ack('search', rest!.batchId);
    expect(await log.cursor('search')).toBe(5);
  });

  it('advances the cursor over every range acked behind a late one', async () => {
    const { log } = fixture({
      maxBatchSize: 2,
      leases: { maxParallelism: 8, leaseMs: 1_000 },
    });

    for (const body of ['a', 'b', 'c', 'd', 'e', 'f']) {
      // eslint-disable-next-line no-await-in-loop
      await offsetsOf(log, [body]);
    }

    const leases = [];

    for (let i = 0; i < 6; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      leases.push(await log.lease('search', 1));
    }

    // Every range but the first is acked while the first is still out.
    for (const lease of leases.slice(1)) {
      // eslint-disable-next-line no-await-in-loop
      await log.ack('search', lease!.batchId);
    }

    expect(await log.cursor('search')).toBeUndefined();
    await log.ack('search', leases[0]!.batchId);
    expect(await log.cursor('search')).toBe(6);
  });

  it('acks a late range behind a hundred settled ones within the bound-parameter limit', async () => {
    const { log, storage } = fixture({ leases: { maxParallelism: 2 } });
    await offsetsOf(
      log,
      Array.from({ length: 100 }, (_, index) => `r${index}`)
    );
    const late = defined(await log.lease('search', 1));

    for (let index = 1; index < 100; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      const lease = defined(await log.lease('search', 1));
      // eslint-disable-next-line no-await-in-loop
      await log.ack('search', lease.batchId);
    }

    const exec = vi.spyOn(storage.sql, 'exec');

    await log.ack('search', late.batchId);
    // SQLite-backed Durable Objects accept at most 100 bound parameters.
    const bindings = exec.mock.calls.map(([, ...values]) => values.length);
    expect(Math.max(...bindings)).toBeLessThanOrEqual(100);
    expect(await log.cursor('search')).toBe(100);
    expect(await log.leases('search')).toEqual([]);
  });

  it('deletes an acked range that retention trimmed entirely', async () => {
    const { log } = fixture({ retention: { maxRecords: 1 }, leases: {} });
    await offsetsOf(log, ['a']);
    const trimmed = defined(await log.lease('search', 1));
    await offsetsOf(log, ['b']);
    await log.trim();

    await log.ack('search', trimmed.batchId);
    expect(await log.leases('search')).toEqual([]);

    const next = defined(await log.lease('search', 1));
    await log.ack('search', next.batchId);
    expect(await log.cursor('search')).toBe(2);
    expect(await log.leases('search')).toEqual([]);
  });

  it('rejects double settlement of one batch', async () => {
    const { log } = fixture({ leases: {} });
    await offsetsOf(log, ['a']);
    const lease = await log.lease('search');
    await log.ack('search', lease!.batchId);
    await expect(log.ack('search', lease!.batchId)).rejects.toThrow(
      LogLeaseError
    );
    await expect(log.nack('search', lease!.batchId)).rejects.toThrow(
      LogLeaseError
    );
  });

  it('rejects an ack or nack from a consumer that does not hold the batch', async () => {
    const { log } = fixture({ leases: {} });
    await offsetsOf(log, ['a']);
    const lease = defined(await log.lease('search', 1));

    await expect(log.ack('billing', lease.batchId)).rejects.toThrow(
      LogLeaseError
    );
    await expect(log.nack('billing', lease.batchId)).rejects.toThrow(
      LogLeaseError
    );
    expect(await log.leases('search')).toMatchObject([
      { batch_id: lease.batchId, state: 'active', attempt: 1 },
    ]);
    expect(await log.cursors()).toEqual({});

    await log.ack('search', lease.batchId);
    expect(await log.cursor('search')).toBe(1);
  });

  it('keeps consumers independent', async () => {
    const { log } = fixture({ leases: {} });
    await offsetsOf(log, ['a', 'b']);

    const search = await log.lease('search', 1);
    const billing = await log.lease('billing', 1);
    expect(search?.firstOffset).toBe(0);
    expect(billing?.firstOffset).toBe(0);

    await log.ack('search', search!.batchId);
    expect(await log.cursors()).toEqual({ search: 1 });
  });

  it('blocks on a poison range without somewhere to send it', async () => {
    const { log } = fixture({ leases: { maxAttempts: 1 } });
    await offsetsOf(log, ['a', 'b']);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      const lease = await log.lease('search', 1);
      expect(lease?.firstOffset).toBe(0);
      // eslint-disable-next-line no-await-in-loop
      await log.nack('search', lease!.batchId);
    }

    expect(await log.cursor('search')).toBeUndefined();
  });

  it('skips a poison range once it has somewhere to go', async () => {
    const poisoned: number[] = [];

    const { log } = fixture({
      leases: {
        maxAttempts: 2,
        onPoison: async (lease) => {
          poisoned.push(lease.firstOffset);
        },
      },
    });

    await offsetsOf(log, ['a', 'b']);

    const first = await log.lease('search', 1);
    await log.nack('search', first!.batchId);
    const second = await log.lease('search', 1);
    await log.nack('search', second!.batchId);

    // The third claim exhausts the budget, so the range is skipped.
    expect(await log.lease('search', 1)).toBeUndefined();
    expect(poisoned).toEqual([0]);

    const next = await log.lease('search', 1);
    expect(next?.firstOffset).toBe(1);
    await log.ack('search', next!.batchId);
    // Committing runs over the skipped range as well as the acked one.
    expect(await log.cursor('search')).toBe(2);
  });

  it('moves the cursor past a poison range even when it is the last one', async () => {
    const { log } = fixture({
      leases: { maxAttempts: 1, onPoison: async () => undefined },
    });

    await offsetsOf(log, ['a']);
    const first = await log.lease('search');
    await log.nack('search', first!.batchId);
    expect(await log.lease('search')).toBeUndefined();
    // Nothing else will be acked, so skipping must commit on its own.
    expect(await log.cursor('search')).toBe(1);
  });

  it('rehydrates a leased range that retention already flushed', async () => {
    const cold = coldStore();

    const { log } = fixture({
      retention: { maxRecords: 1 },
      cold,
      leases: {},
    });

    await offsetsOf(log, ['a', 'b']);

    const lease = await log.lease('search', 1);
    await log.nack('search', lease!.batchId);
    // Retention moves the leased offset to cold storage mid-flight.
    await log.trim();

    const retry = await log.lease('search', 1);
    expect(retry?.records.map((record) => record.body)).toEqual(['a']);
  });

  it('refuses lease calls when leases are not enabled', async () => {
    const { log } = fixture();
    await expect(log.lease('search')).rejects.toThrow(/leases option/);
  });

  it('reports backlog from the furthest-behind consumer', async () => {
    const { log } = fixture();
    await offsetsOf(log, ['a', 'b', 'c']);
    expect((await log.load()).outbound.pendingDeliveries).toBe(0);

    await log.commit('search', 3);
    await log.commit('billing', 1);
    expect((await log.load()).outbound.pendingDeliveries).toBe(2);

    await log.commit('billing', 3);
    expect((await log.load()).outbound.pendingDeliveries).toBe(0);
  });

  it('trims in batches larger than one page', async () => {
    const { log } = fixture({
      maxBatchSize: 2,
      retention: { maxRecords: 1 },
    });

    await offsetsOf(log, ['a', 'b']);
    await offsetsOf(log, ['c', 'd']);
    await offsetsOf(log, ['e']);
    expect(await log.trim()).toBe(4);
    expect(await log.bounds()).toEqual({
      oldestOffset: 4,
      hotOffset: 4,
      nextOffset: 5,
    });
  });

  const partBytes = 1024 * 1024;
  const encoder = new TextEncoder();

  const payloadBytes = (body: string) =>
    encoder.encode(serialize(body)).byteLength;

  const threePartPayload = 'abc'.repeat(750_000);

  const bodyOfSerializedBytes = (bytes: number) =>
    'x'.repeat(bytes - payloadBytes(''));

  const splitSurrogatePairAtBoundary = /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/;

  const partRows = (storage: FakeStorage) =>
    storage.sql
      .exec<{ offset: number; part: number; data: string }>(
        `SELECT "offset", part, data FROM durability_log_parts
         ORDER BY "offset", part`
      )
      .toArray();

  const recordParts = (storage: FakeStorage) =>
    storage.sql
      .exec(
        'SELECT "offset", parts FROM durability_log_records ORDER BY "offset"'
      )
      .toArray();

  const heldBytes = (storage: FakeStorage) =>
    storage.sql
      .exec(
        "SELECT total_bytes FROM durability_log_seq WHERE channel = 'default'"
      )
      .one()['total_bytes'];

  it('rolls back the batch, parts, bytes and offsets on a late insert failure', async () => {
    const { log, storage } = fixture();
    storage.sql
      .exec(`CREATE TRIGGER reject_second BEFORE INSERT ON durability_log_records
      WHEN NEW."offset" = 1 BEGIN SELECT RAISE(ABORT, 'late failure'); END`);
    await expect(offsetsOf(log, [threePartPayload, 'last'])).rejects.toThrow(
      'late failure'
    );
    expect(partRows(storage)).toEqual([]);
    expect(recordParts(storage)).toEqual([]);
    expect(await offsetsOf(log, ['next'])).toEqual([0]);
    expect(heldBytes(storage)).toBe(payloadBytes('next'));
  });

  it('round-trips a payload larger than one row through read and lease', async () => {
    const { log, storage } = fixture({ leases: {} });
    expect(await offsetsOf(log, ['before', threePartPayload, 'after'])).toEqual(
      [0, 1, 2]
    );

    expect(recordParts(storage)).toEqual([
      { offset: 0, parts: 0 },
      { offset: 1, parts: 2 },
      { offset: 2, parts: 0 },
    ]);
    expect(partRows(storage).map(({ offset, part }) => [offset, part])).toEqual(
      [
        [1, 1],
        [1, 2],
      ]
    );
    expect(heldBytes(storage)).toBe(
      payloadBytes('before') +
        payloadBytes(threePartPayload) +
        payloadBytes('after')
    );

    const page = await log.read({ from: 0 });
    expect(page.records.map((record) => record.body)).toEqual([
      'before',
      threePartPayload,
      'after',
    ]);
    expect(page.nextOffset).toBe(3);

    const lease = await log.lease('worker');
    expect(lease?.records.map((record) => record.body)).toEqual([
      'before',
      threePartPayload,
      'after',
    ]);
  });

  it('splits multi-byte characters and emoji only between code points', async () => {
    const { log, storage } = fixture();
    const prefixBytes = payloadBytes('') - '"}'.length;
    const bytesBeforePartBoundary = 2;

    const body = [
      'a'.repeat(partBytes - prefixBytes - bytesBeforePartBoundary),
      '\u{1F600}'.repeat(1_000),
      '\u00e9\u4e2d'.repeat(300_000),
      '\u{1F680}'.repeat(10),
    ].join('');

    await offsetsOf(log, [body]);

    const inline = storage.sql
      .exec<{ payload: string }>('SELECT payload FROM durability_log_records')
      .one().payload;

    const pieces = [inline, ...partRows(storage).map(({ data }) => data)];
    expect(pieces).toHaveLength(3);

    for (const piece of pieces) {
      expect(encoder.encode(piece).byteLength).toBeLessThanOrEqual(partBytes);
      expect(piece).not.toMatch(splitSurrogatePairAtBoundary);
    }

    expect(encoder.encode(inline).byteLength).toBe(
      partBytes - bytesBeforePartBoundary
    );
    expect((await log.read({ from: 0 })).records[0]?.body).toBe(body);
    expect(heldBytes(storage)).toBe(payloadBytes(body));
  });

  it('keeps a payload of exactly one part inline', async () => {
    const { log, storage } = fixture();
    const exact = bodyOfSerializedBytes(partBytes);
    const over = bodyOfSerializedBytes(partBytes + 1);
    await offsetsOf(log, [exact, over]);

    expect(recordParts(storage)).toEqual([
      { offset: 0, parts: 0 },
      { offset: 1, parts: 1 },
    ]);
    expect(partRows(storage)).toEqual([{ offset: 1, part: 1, data: '}' }]);
    expect(
      (await log.read({ from: 0 })).records.map((record) => record.body)
    ).toEqual([exact, over]);
  });

  it('writes no parts for a deduplicated large record', async () => {
    const { log, storage } = fixture();

    expect(
      await log.append([
        { deduplicationKey: 'large', body: threePartPayload },
        { deduplicationKey: 'large', body: threePartPayload },
      ])
    ).toMatchObject({ success: true, value: [0, 0] });
    expect(
      await log.append({
        deduplicationKey: 'large',
        body: threePartPayload,
      })
    ).toMatchObject({ success: true, value: [0] });

    expect(partRows(storage)).toHaveLength(2);
    expect(heldBytes(storage)).toBe(payloadBytes(threePartPayload));
  });

  it('deletes parts with discarded records', async () => {
    const { log, storage } = fixture();
    await offsetsOf(log, [threePartPayload, threePartPayload, 'small']);

    expect(await log.discardBefore(1)).toBe(1);
    expect(partRows(storage).map(({ offset }) => offset)).toEqual([1, 1]);
    expect(await log.discardBefore(3)).toBe(2);
    expect(partRows(storage)).toEqual([]);
    expect(heldBytes(storage)).toBe(0);
  });

  it('deletes parts with records trimmed without cold storage', async () => {
    const { log, storage } = fixture({ retention: { maxRecords: 1 } });
    await offsetsOf(log, [threePartPayload, threePartPayload, 'small']);

    expect(await log.trim()).toBe(2);
    expect(partRows(storage)).toEqual([]);
    expect(heldBytes(storage)).toBe(payloadBytes('small'));
  });

  it('flushes reassembled payloads to cold storage and deletes their parts', async () => {
    const cold = coldStore();
    const { log, storage } = fixture({ retention: { maxRecords: 1 }, cold });
    await offsetsOf(log, [threePartPayload, 'small', threePartPayload]);

    expect(await log.trim()).toBe(2);
    expect(
      [...cold.segments.values()].flat().map((record) => record.body)
    ).toEqual([threePartPayload, 'small']);
    expect(partRows(storage).map(({ offset }) => offset)).toEqual([2, 2]);
    expect(heldBytes(storage)).toBe(payloadBytes(threePartPayload));

    expect(
      (await log.read({ from: 0 })).records.map((record) => record.body)
    ).toEqual([threePartPayload, 'small']);
  });

  it('bounds each cold segment by payload bytes', async () => {
    const cold = coldStore();
    const { log } = fixture({ retention: { maxRecords: 1 }, cold });
    const segmentHalf = 'h'.repeat(33 * 1024 * 1024);
    await offsetsOf(log, ['small', segmentHalf, segmentHalf, 'last']);

    expect(await log.trim()).toBe(3);
    expect(
      [...cold.segments.values()].map((records) =>
        records.map((record) => record.offset)
      )
    ).toEqual([[0, 1], [2]]);
  });

  it('replays the exact segment after a lost response and restart with a smaller batch', async () => {
    const store = refusingColdStore();
    const writes: LogSegment<string>[] = [];

    const cold: LogColdStorage<string> = {
      write: async (segment) => {
        writes.push(segment);
        const locator = await store.write(segment);

        if (writes.length === 1) {
          throw new Error('lost response');
        }

        return locator;
      },
      read: store.read,
    };

    const retention = { maxRecords: 1 };
    const { log, storage } = fixture({ cold, retention });
    const large = { body: threePartPayload, deduplicationKey: 'key' };
    await log.append([large, large, { body: 'b' }, { body: 'c' }]);
    await expect(log.trim()).rejects.toThrow('lost response');
    expect(partRows(storage)).toHaveLength(2);

    const restarted = new DurabilityLog<string>({
      context: contextFor(storage),
      maxBatchSize: 1,
      cold,
      retention,
    });

    vi.advanceTimersByTime(10);
    expect(await restarted.append(large)).toMatchObject({ value: [0] });
    await offsetsOf(restarted, ['d']);
    expect(await restarted.trim()).toBe(3);
    expect(writes[0]?.records.map(({ body }) => body)).toEqual([
      threePartPayload,
      'b',
    ]);
    expect(writes[1]).toEqual(writes[0]);
    expect(heldBytes(storage)).toBe(payloadBytes('d'));
    expect(partRows(storage)).toEqual([]);
    expect(await restarted.append(large)).toMatchObject({ value: [4] });
  });

  it('retries a cold flush of a split record over the same range', async () => {
    const store = refusingColdStore();
    let failing = true;

    const { log, storage } = fixture({
      retention: { maxRecords: 1 },
      cold: {
        write: async (segment) => {
          if (failing) {
            failing = false;
            store.written.push([segment.firstOffset, segment.lastOffset]);
            throw new Error('cold storage unavailable');
          }

          return store.write(segment);
        },
        read: store.read,
      },
    });

    await offsetsOf(log, [threePartPayload, 'b']);
    await expect(log.trim()).rejects.toThrow('cold storage unavailable');

    await offsetsOf(log, ['c', 'd']);
    expect(await log.trim()).toBe(3);
    expect(store.written).toEqual([
      [0, 0],
      [0, 0],
      [1, 2],
    ]);
    expect(partRows(storage)).toEqual([]);
    expect((await log.read({ from: 0, limit: 1 })).records[0]?.body).toBe(
      threePartPayload
    );
  });

  it('refuses to downgrade while a record is split into parts', async () => {
    const { log, storage } = fixture();
    const context = contextFor(storage);
    await offsetsOf(log, [threePartPayload, 'small']);

    expect(() =>
      DurabilityLog.migrate(context, 'durability_0019_log_channels')
    ).toThrow(/cannot_downgrade_split_payloads/);
    expect(partRows(storage)).toHaveLength(2);

    await log.discardBefore(1);
    expect(
      DurabilityLog.migrate(context, 'durability_0019_log_channels').rolledBack
    ).toEqual([
      'durability_0033_log_drop_appended_index',
      'durability_0026_create_log_pending_flushes',
      'durability_0025_log_parts',
    ]);
    expect(
      storage.sql
        .exec(
          "SELECT name FROM sqlite_master WHERE name = 'durability_log_parts'"
        )
        .toArray()
    ).toEqual([]);
    expect(
      storage.sql.exec('SELECT * FROM durability_log_records').toArray()
    ).toMatchObject([{ offset: 1 }]);
  });

  const sizedBodies = ['a'.repeat(100), 'b'.repeat(100), 'c'.repeat(100)];
  const sizedBytes = payloadBytes('a'.repeat(100));

  it('stops a read at its byte budget but returns at least one record', async () => {
    const { log } = fixture();
    await offsetsOf(log, sizedBodies);

    const fitting = await log.read({ from: 0, maxBytes: sizedBytes * 2 + 1 });
    expect(fitting.records.map((record) => record.offset)).toEqual([0, 1]);
    expect(fitting).toMatchObject({ nextOffset: 2, lag: 1 });

    const oversized = await log.read({ from: 1, maxBytes: 1 });
    expect(oversized.records.map((record) => record.offset)).toEqual([1]);
    expect(oversized).toMatchObject({ nextOffset: 2, lag: 1 });

    const limited = await log.read({ from: 0, limit: 1, maxBytes: 1_000_000 });
    expect(limited.records.map((record) => record.offset)).toEqual([0]);

    await expect(log.read({ from: 0, maxBytes: 0 })).rejects.toThrow(
      /maxBytes/
    );
  });

  it('applies the byte budget to records read back from cold storage', async () => {
    const cold = coldStore();
    const { log } = fixture({ retention: { maxRecords: 1 }, cold });
    await offsetsOf(log, [...sizedBodies, 'last']);
    expect(await log.trim()).toBe(3);

    const page = await log.read({ from: 0, maxBytes: sizedBytes * 2 });
    expect(page.records.map((record) => record.offset)).toEqual([0, 1]);
    expect(page.nextOffset).toBe(2);

    const single = await log.read({ from: 0, maxBytes: 1 });
    expect(single.records.map((record) => record.offset)).toEqual([0]);
  });

  it('ends a leased range where its byte budget stopped it', async () => {
    const { log } = fixture({ leases: { maxParallelism: 2 } });
    await offsetsOf(log, sizedBodies);

    const first = await log.lease('worker', undefined, {
      maxBytes: sizedBytes * 2,
    });

    expect(first).toMatchObject({ firstOffset: 0, lastOffset: 1 });
    expect(first?.records.map((record) => record.offset)).toEqual([0, 1]);

    const second = await log.lease('worker', 10, { maxBytes: 1 });

    expect(second).toMatchObject({ firstOffset: 2, lastOffset: 2 });

    await log.ack('worker', defined(first).batchId);
    expect(await log.cursor('worker')).toBe(2);

    await log.nack('worker', defined(second).batchId);
    const redelivered = await log.lease('worker');
    expect(redelivered).toMatchObject({
      firstOffset: 2,
      lastOffset: 2,
      attempt: 2,
    });
    await log.ack('worker', defined(redelivered).batchId);
    expect(await log.cursor('worker')).toBe(3);
  });

  it('keeps the byte budget when an overlapping lease selects again', async () => {
    const { log } = fixture({ leases: { maxParallelism: 2 } });
    await offsetsOf(log, sizedBodies);

    const leases = await Promise.all([
      log.lease('worker', 10, { maxBytes: sizedBytes }),
      log.lease('worker', 10, { maxBytes: sizedBytes }),
    ]);

    expect(
      leases.map((lease) => [lease?.firstOffset, lease?.lastOffset])
    ).toEqual([
      [0, 0],
      [1, 1],
    ]);
  });
});

describe('log channels', () => {
  it.each(['default', 'library'])(
    'does not reserve %s when a migration fails',
    (channel) => {
      const storage = new FakeStorage();
      const context = contextFor(storage);
      vi.spyOn(storage, 'transactionSync').mockImplementationOnce(() => {
        throw new Error('migration unavailable');
      });
      const config = { context, channel };
      expect(() => new DurabilityLog(config)).toThrow('migration unavailable');
      expect(() => new DurabilityLog(config)).not.toThrow();
      expect(() => new DurabilityLog(config)).toThrow('already attached');
    }
  );

  it('accepts legacy cold segments without channel metadata', async () => {
    const segment: LogSegment<string> = {
      firstOffset: 0,
      lastOffset: 0,
      records: [],
    };

    const cold: LogColdStorage<string> = {
      write: async ({ channel = 'default', firstOffset }) =>
        JSON.stringify([channel, firstOffset]),
      read: async () => [],
    };

    await expect(cold.write(segment)).resolves.toBe('["default",0]');
  });

  const beforeChannels = 'durability_0007_create_log';
  const leasesBeforeChannels = 'durability_0008_create_log_leases';

  const append = async (
    log: DurabilityLog<string>,
    records: { body: string; deduplicationKey?: string }[]
  ): Promise<number[]> => {
    const result = await log.append(records);

    if (!result.success) {
      throw new Error(`append rejected: ${result.error.message}`);
    }

    return result.value;
  };

  /** One bucket shared by every channel, keyed by channel as the README asks. */
  const sharedCold = () => {
    const segments = new Map<string, LogRecord<string>[]>();
    const written: LogSegment<string>[] = [];

    const cold: LogColdStorage<string> = {
      write: async (segment) => {
        written.push(segment);
        const locator = JSON.stringify([segment.channel, segment.firstOffset]);

        if (segments.has(locator)) {
          throw new Error(`segment ${locator} already exists`);
        }

        segments.set(locator, segment.records);

        return locator;
      },
      read: async (locator) => segments.get(locator),
    };

    return { cold, segments, written };
  };

  it('allows one log per channel on a scheduler', () => {
    const context = contextFor(new FakeStorage());
    new DurabilityLog({ context });
    new DurabilityLog({ context, channel: 'library' });

    expect(() => new DurabilityLog({ context })).toThrow(
      'DurabilityLog for channel "default" is already attached to this scheduler'
    );
    expect(() => new DurabilityLog({ context, channel: 'library' })).toThrow(
      'DurabilityLog for channel "library" is already attached to this scheduler'
    );
    expect(() => new DurabilityLog({ context, channel: '' })).toThrow(
      'DurabilityLog channel must be a non-empty string'
    );
  });

  it('counts offsets and deduplicates per channel', async () => {
    const context = contextFor(new FakeStorage());
    const app = new DurabilityLog<string>({ context });
    const library = new DurabilityLog<string>({ context, channel: 'library' });

    expect(
      await append(app, [{ body: 'app-a', deduplicationKey: 'k' }])
    ).toEqual([0]);
    expect(
      await append(library, [{ body: 'library-a', deduplicationKey: 'k' }])
    ).toEqual([0]);
    expect(await append(app, [{ body: 'app-b' }, { body: 'app-c' }])).toEqual([
      1, 2,
    ]);
    expect(
      await append(library, [
        { body: 'ignored', deduplicationKey: 'k' },
        { body: 'library-b' },
      ])
    ).toEqual([0, 1]);

    expect((await app.read({ from: 0 })).records.map((r) => r.body)).toEqual([
      'app-a',
      'app-b',
      'app-c',
    ]);
    expect(
      (await library.read({ from: 0 })).records.map((r) => r.body)
    ).toEqual(['library-a', 'library-b']);
    expect(await library.bounds()).toEqual({
      oldestOffset: 0,
      hotOffset: 0,
      nextOffset: 2,
    });

    await app.commit('search', 3);
    await library.commit('search', 1);
    await library.commit('audit', 0);
    expect(await app.cursors()).toEqual({ search: 3 });
    expect(await library.cursors()).toEqual({ search: 1, audit: 0 });
    expect((await app.load()).outbound.pendingDeliveries).toBe(0);
    expect((await library.load()).outbound.pendingDeliveries).toBe(2);
  });

  it('starts a new channel at offset zero without writing on construction', async () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    const app = new DurabilityLog<string>({ context });
    await append(app, [{ body: 'a' }]);
    const library = new DurabilityLog<string>({ context, channel: 'library' });

    expect(await library.bounds()).toEqual({
      oldestOffset: 0,
      hotOffset: 0,
      nextOffset: 0,
    });
    expect(await library.read({ from: 0 })).toMatchObject({
      records: [],
      nextOffset: 0,
    });
    expect(
      storage.sql
        .exec('SELECT channel FROM durability_log_seq ORDER BY channel')
        .toArray()
    ).toEqual([{ channel: 'default' }]);
  });

  it('trims, flushes, and forgets one channel without touching another', async () => {
    const context = contextFor(new FakeStorage());
    const { cold, written } = sharedCold();

    const app = new DurabilityLog<string>({
      context,
      retention: { maxRecords: 1 },
      cold,
    });

    const library = new DurabilityLog<string>({
      context,
      channel: 'library',
      retention: { maxRecords: 2 },
      cold,
    });

    await append(app, [
      { body: 'app-a' },
      { body: 'app-b' },
      { body: 'app-c' },
    ]);
    await append(library, [
      { body: 'library-a' },
      { body: 'library-b' },
      { body: 'library-c' },
    ]);

    expect(await app.trim()).toBe(2);
    expect(await library.bounds()).toEqual({
      oldestOffset: 0,
      hotOffset: 0,
      nextOffset: 3,
    });
    expect(await library.trim()).toBe(1);
    expect(
      written.map(({ channel, firstOffset, lastOffset }) => ({
        channel,
        firstOffset,
        lastOffset,
      }))
    ).toEqual([
      {
        channel: 'default',
        firstOffset: 0,
        lastOffset: 1,
      },
      {
        channel: 'library',
        firstOffset: 0,
        lastOffset: 0,
      },
    ]);

    // Both channels flushed offset 0; each rehydrates its own.
    expect((await app.read({ from: 0 })).records.map((r) => r.body)).toEqual([
      'app-a',
      'app-b',
    ]);
    expect(
      (await library.read({ from: 0, limit: 1 })).records.map((r) => r.body)
    ).toEqual(['library-a']);

    expect(await library.forgetColdBefore(1)).toBe(1);
    await expect(library.read({ from: 0 })).rejects.toThrow(LogTruncatedError);
    expect((await app.read({ from: 0 })).records).toHaveLength(2);
    expect(await app.bounds()).toEqual({
      oldestOffset: 0,
      hotOffset: 2,
      nextOffset: 3,
    });
  });

  it('keeps byte budgets separate per channel', async () => {
    const context = contextFor(new FakeStorage());

    const app = new DurabilityLog<string>({
      context,
      retention: { maxBytes: 200 },
    });

    const library = new DurabilityLog<string>({ context, channel: 'library' });
    await append(library, [{ body: 'x'.repeat(300) }]);
    await append(app, [{ body: 'aaa' }]);

    expect(await app.trim()).toBe(0);
    expect((await library.bounds()).hotOffset).toBe(0);
  });

  it('settles, reclaims, and allocates leases only within their channel', async () => {
    const context = contextFor(new FakeStorage());

    const app = new DurabilityLog<string>({
      context,
      leases: { leaseMs: 1_000 },
    });

    const library = new DurabilityLog<string>({
      context,
      channel: 'library',
      leases: { leaseMs: 1_000 },
    });

    await append(app, [{ body: 'app-a' }, { body: 'app-b' }]);
    await append(library, [{ body: 'library-a' }, { body: 'library-b' }]);
    const uuid = vi.spyOn(crypto, 'randomUUID');
    uuid.mockReturnValue('0-0-0-0-same');

    const appLease = await app.lease('worker', 1);
    const libraryLease = await library.lease('worker', 1);
    expect(appLease).toMatchObject({ batchId: '0-0-0-0-same', firstOffset: 0 });
    expect(libraryLease).toMatchObject({
      batchId: '0-0-0-0-same',
      firstOffset: 0,
    });
    expect(libraryLease?.records.map((r) => r.body)).toEqual(['library-a']);

    await app.ack('worker', '0-0-0-0-same');
    expect(await app.cursor('worker')).toBe(1);
    expect(await library.cursor('worker')).toBeUndefined();
    expect(await library.leases('worker')).toMatchObject([
      { batch_id: '0-0-0-0-same', state: 'active' },
    ]);
    await expect(app.ack('worker', '0-0-0-0-same')).rejects.toThrow(
      LogLeaseError
    );

    // Expiry reclaims only the channel's own range.
    vi.advanceTimersByTime(1_001);
    uuid.mockReturnValue('0-0-0-0-next');
    expect(await app.lease('worker', 1)).toMatchObject({
      firstOffset: 1,
      attempt: 1,
    });
    expect(await library.lease('worker', 1)).toMatchObject({
      batchId: '0-0-0-0-next',
      firstOffset: 0,
      attempt: 2,
    });
    await library.nack('worker', '0-0-0-0-next');
    expect(await app.leases('worker')).toMatchObject([
      { first_offset: 1, state: 'active' },
    ]);
  });

  it('keeps legacy records, cursors, locators, and pending leases on the default channel', async () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    DurabilityLog.migrate(context, beforeChannels);
    migrateCapability(
      storage,
      'logLeases',
      durabilityLogLeaseMigrations,
      leasesBeforeChannels
    );

    for (const [offset, body] of [
      [1, 'b'],
      [2, 'c'],
    ] as const) {
      storage.sql.exec(
        `INSERT INTO durability_log_records
         ("offset", dedup_key, payload, bytes, appended_at)
         VALUES (?, ?, ?, 1, 0)`,
        offset,
        `["library",${offset}]`,
        serialize(body)
      );
    }

    storage.sql.exec(
      'UPDATE durability_log_seq SET next_offset = 3, total_bytes = 2'
    );
    storage.sql.exec(
      `INSERT INTO durability_log_segments VALUES (0, 0, 'r2://legacy/0', 1, 0)`
    );
    storage.sql.exec(
      `INSERT INTO durability_log_cursors VALUES ('audit', 1, 0), ('worker', 1, 0)`
    );
    storage.sql.exec(
      `INSERT INTO durability_log_leases
       VALUES ('legacy-batch', 'worker', 1, 1, 'pending', 1, 0, 0)`
    );
    storage.sql.exec(
      `INSERT INTO durability_log_allocations VALUES ('worker', 2)`
    );

    const read = vi.fn(async (locator: string) =>
      locator === 'r2://legacy/0'
        ? [
            {
              offset: 0,
              deduplicationKey: 'a',
              body: 'a',
              appendedAt: 0,
            },
          ]
        : undefined
    );

    const log = new DurabilityLog<string>({
      context,
      leases: {},
      cold: {
        write: async () => 'unused',
        read,
      },
    });

    new DurabilityLog<string>({ context, channel: 'library' });

    expect(await log.bounds()).toEqual({
      oldestOffset: 0,
      hotOffset: 1,
      nextOffset: 3,
    });
    expect((await log.read({ from: 0 })).records.map((r) => r.body)).toEqual([
      'a',
    ]);
    expect(read).toHaveBeenCalledWith('r2://legacy/0');
    expect(await log.cursors()).toEqual({ audit: 1, worker: 1 });
    expect(
      await append(log, [
        { body: 'repeat', deduplicationKey: '["library",2]' },
        { body: 'd' },
      ])
    ).toEqual([2, 3]);

    const redelivered = await log.lease('worker');
    expect(redelivered).toMatchObject({
      firstOffset: 1,
      lastOffset: 1,
      attempt: 2,
      records: [{ body: 'b' }],
    });
    await log.ack('worker', redelivered!.batchId);
    expect(await log.cursor('worker')).toBe(2);
    expect(await log.lease('worker')).toMatchObject({
      firstOffset: 2,
      lastOffset: 3,
    });
  });

  it('refuses a downgrade that would discard non-default channels', async () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    const app = new DurabilityLog<string>({ context, leases: {} });

    const library = new DurabilityLog<string>({
      context,
      channel: 'library',
      leases: {},
    });

    await append(app, [{ body: 'app' }]);
    await append(library, [{ body: 'library' }]);
    await library.lease('worker');

    expect(() => DurabilityLog.migrate(context, beforeChannels)).toThrow(
      /cannot_downgrade_nondefault_channels/
    );
    expect(() =>
      migrateCapability(
        storage,
        'logLeases',
        durabilityLogLeaseMigrations,
        leasesBeforeChannels
      )
    ).toThrow(/cannot_downgrade_nondefault_channels/);
    expect(
      storage.sql
        .exec(
          "SELECT name FROM sqlite_master WHERE name LIKE 'durability_log%guard'"
        )
        .toArray()
    ).toEqual([]);
    expect((await library.read({ from: 0 })).records).toHaveLength(1);
    expect(await library.leases('worker')).toHaveLength(1);
  });

  it('drops the unused append-time index from an existing log and restores it on downgrade', async () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);

    const appendedIndex = () =>
      storage.sql
        .exec(
          `SELECT name FROM sqlite_master
           WHERE name = 'durability_log_records_appended_idx'`
        )
        .toArray();

    DurabilityLog.migrate(context, 'durability_0019_log_channels');
    expect(appendedIndex()).toHaveLength(1);

    const log = new DurabilityLog<string>({ context });
    expect(appendedIndex()).toEqual([]);
    expect(await append(log, [{ body: 'a' }])).toEqual([0]);

    expect(
      storage.sql
        .exec<{ detail: string }>(
          `EXPLAIN QUERY PLAN
           SELECT COUNT(*) AS count FROM durability_log_records
           WHERE channel = ?`,
          'default'
        )
        .toArray()
        .map(({ detail }) => detail)
    ).toEqual([
      'SEARCH durability_log_records USING COVERING INDEX sqlite_autoindex_durability_log_records_1 (channel=?)',
    ]);

    expect(
      DurabilityLog.migrate(
        context,
        'durability_0026_create_log_pending_flushes'
      ).rolledBack
    ).toEqual(['durability_0033_log_drop_appended_index']);
    expect(appendedIndex()).toHaveLength(1);
  });

  it('downgrades default-only data to the legacy shape', async () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    const app = new DurabilityLog<string>({ context, leases: {} });
    await append(app, [{ body: 'a' }, { body: 'b' }]);
    await app.commit('audit', 1);
    await app.lease('worker', 1);

    expect(
      migrateCapability(
        storage,
        'logLeases',
        durabilityLogLeaseMigrations,
        leasesBeforeChannels
      ).rolledBack
    ).toEqual(['durability_0024_log_lease_channels']);
    expect(DurabilityLog.migrate(context, beforeChannels).rolledBack).toEqual([
      'durability_0033_log_drop_appended_index',
      'durability_0026_create_log_pending_flushes',
      'durability_0025_log_parts',
      'durability_0019_log_channels',
    ]);
    expect(
      storage.sql.exec('SELECT * FROM durability_log_seq').toArray()
    ).toEqual([
      {
        id: 1,
        next_offset: 2,
        total_bytes: expect.any(Number),
      },
    ]);
    expect(
      storage.sql
        .exec('SELECT "offset", dedup_key FROM durability_log_records')
        .toArray()
    ).toHaveLength(2);
    expect(
      storage.sql.exec('SELECT * FROM durability_log_cursors').toArray()
    ).toMatchObject([{ consumer: 'audit', offset: 1 }]);
    expect(
      storage.sql
        .exec('SELECT batch_id, consumer FROM durability_log_leases')
        .toArray()
    ).toMatchObject([{ consumer: 'worker' }]);
  });
});
