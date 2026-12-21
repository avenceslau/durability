import { exports as workerExports } from 'cloudflare:workers';
import { evictDurableObject } from 'cloudflare:test';
import { scheduler } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';

describe('durable log', () => {
  const objectFor = (name: string) =>
    workerExports.LogTestObject.getByName(name);

  it('retains records across eviction so a consumer replays history', async () => {
    const name = crypto.randomUUID();
    const stub = objectFor(name);

    const appended = await stub.append([
      { body: { topic: 'a', value: 1 } },
      { body: { topic: 'b', value: 2 } },
    ]);

    expect(appended).toMatchObject({ success: true, value: [0, 1] });

    await stub.commit('search', 2);
    await evictDurableObject(stub);

    const revived = objectFor(name);
    expect(await revived.cursors()).toEqual({ search: 2 });
    const page = await revived.read(0);
    expect(page.records.map((record) => record.body.topic)).toEqual(['a', 'b']);
    expect(page).toMatchObject({ nextOffset: 2, lag: 0 });
  });

  it('keeps offsets monotonic and deduplicates a repeated append', async () => {
    const stub = objectFor(crypto.randomUUID());

    const first = await stub.append([
      { deduplicationKey: 'k1', body: { topic: 'a', value: 1 } },
    ]);

    const repeat = await stub.append([
      { deduplicationKey: 'k1', body: { topic: 'a', value: 1 } },
      { deduplicationKey: 'k2', body: { topic: 'b', value: 2 } },
    ]);

    expect(first).toMatchObject({ success: true, value: [0] });
    expect(repeat).toMatchObject({ success: true, value: [0, 1] });
    expect(await stub.bounds()).toEqual({
      oldestOffset: 0,
      hotOffset: 0,
      nextOffset: 2,
    });
  });

  it('rejects malformed keys before allocating offsets or parts', async () => {
    const stub = objectFor(crypto.randomUUID());
    const body = { topic: 'a', value: 1 };

    const rejectedBatch = await stub.append([
      { deduplicationKey: '\ud800', body },
      { deduplicationKey: '\ud801', body },
    ]);

    expect({
      rejectedBatch,
      bounds: await stub.bounds(),
      page: await stub.read(0),
    }).toMatchObject({
      rejectedBatch: { success: false },
      bounds: { nextOffset: 0 },
      page: { records: [] },
    });
  });

  it('flushes to R2 beyond retention and rehydrates a late reader', async () => {
    const stub = objectFor(crypto.randomUUID());
    await stub.append(
      [1, 2, 3, 4, 5].map((value) => ({ body: { topic: 'a', value } }))
    );
    // The object retains three records; the rest move to R2.
    expect(await stub.trim()).toBe(2);
    expect(await stub.bounds()).toEqual({
      oldestOffset: 0,
      hotOffset: 2,
      nextOffset: 5,
    });

    // Offset 0 now lives only in R2, and reading it fetches it back.
    const rehydrated = await stub.read(0, 2);
    expect(rehydrated.records.map((record) => record.body.value)).toEqual([
      1, 2,
    ]);
    expect((await stub.read(rehydrated.nextOffset)).records).toHaveLength(3);

    // Forgetting the segment is how an R2 lifecycle rule is mirrored.
    expect(await stub.forgetColdBefore(2)).toBe(1);
    // Wrapped so the RPC rejection is consumed inside the assertion.
    await expect(async () => {
      await stub.read(0);
    }).rejects.toThrow(/was trimmed/);
    expect((await stub.read(2)).records).toHaveLength(3);
  });

  it('leases distinct ranges and survives eviction mid-flight', async () => {
    const name = crypto.randomUUID();
    const stub = objectFor(name);
    await stub.append(
      [1, 2, 3].map((value) => ({ body: { topic: 'a', value } }))
    );

    const first = await stub.lease('search', 1);
    const second = await stub.lease('search', 1);
    expect(first?.firstOffset).toBe(0);
    expect(second?.firstOffset).toBe(1);
    // Both ranges are held, so a third poller gets nothing.
    expect(await stub.lease('search', 1)).toBeUndefined();

    await evictDurableObject(stub);
    const revived = objectFor(name);
    // Leases are durable, so eviction does not hand offset 0 to anyone else.
    expect(await revived.lease('search', 1)).toBeUndefined();

    // The later range acking first must not commit past the earlier one.
    await revived.ackLease('search', second!.batchId);
    expect(await revived.cursor('search')).toBeUndefined();
    await revived.ackLease('search', first!.batchId);
    expect(await revived.cursor('search')).toBe(2);
  });

  it('retains both sides of a discard gap across eviction and late ACKs', async () => {
    const name = crypto.randomUUID();
    const stub = objectFor(name);
    await stub.append(
      [0, 1, 2, 3].map((value) => ({ body: { topic: 'a', value } }))
    );

    const original = await stub.lease('search', 4);
    await stub.nackLease('search', original!.batchId);
    expect(await stub.trim()).toBe(1);
    expect(await stub.discardBefore(2)).toBe(1);

    await evictDurableObject(stub);
    const revived = objectFor(name);
    await expect(async () => {
      await revived.lease('search');
    }).rejects.toThrow(/offset 1 was trimmed/);
    const prefix = await revived.lease('search');
    const suffix = await revived.lease('search');
    expect(prefix?.records.map(({ offset }) => offset)).toEqual([0]);
    expect(suffix?.records.map(({ offset }) => offset)).toEqual([2, 3]);
    await revived.ackLease('search', suffix!.batchId);
    expect(await revived.cursor('search')).toBeUndefined();
    await revived.ackLease('search', prefix!.batchId);
    expect(await revived.cursor('search')).toBe(4);
  });

  it('acks a late range behind a hundred settled ones', async () => {
    const stub = objectFor(crypto.randomUUID());
    await stub.append(
      Array.from({ length: 100 }, (_, value) => ({
        body: { topic: 'a', value },
      }))
    );
    // One delete naming every settled range would exceed the platform's 100
    // bound parameters per query.
    expect(await stub.ackLateLease('search', 99)).toBe(100);
  });

  it('fences the previous holder once a lease expires', async () => {
    const stub = objectFor(crypto.randomUUID());
    await stub.append([{ body: { topic: 'a', value: 1 } }]);
    const held = await stub.lease('search', 1);

    await scheduler.wait(1_100);
    const stolen = await stub.lease('search', 1);
    expect(stolen).toMatchObject({ firstOffset: 0, attempt: 2 });

    await expect(async () => {
      await stub.ackLease('search', held!.batchId);
    }).rejects.toThrow(/is not held/);
    await stub.ackLease('search', stolen!.batchId);
    expect(await stub.cursor('search')).toBe(1);
  });

  it('reports backlog from the furthest-behind consumer', async () => {
    const stub = objectFor(crypto.randomUUID());
    await stub.append(
      [1, 2, 3].map((value) => ({ body: { topic: 'a', value } }))
    );
    await stub.commit('fast', 3);
    await stub.commit('slow', 1);
    expect((await stub.load()).outbound.pendingDeliveries).toBe(2);
  });

  it('keeps a NUL-named channel apart in SQLite and R2 across eviction', async () => {
    const name = crypto.randomUUID();
    const stub = objectFor(name);
    const consumer = 'worker\u0000a';
    await stub.append(
      [1, 2, 3, 4].map((value) => ({
        deduplicationKey: `key\u0000${value}`,
        body: { topic: 'default', value },
      }))
    );
    expect(
      await stub.appendPeer(
        [1, 2].map((value) => ({
          deduplicationKey: `key\u0000${value}`,
          body: { topic: 'peer', value },
        }))
      )
    ).toMatchObject({ success: true, value: [0, 1] });

    // Both channels flush a segment starting at offset 0 into one bucket.
    expect(await stub.trim()).toBe(1);
    expect(await stub.trimPeer()).toBe(1);

    const defaultLease = await stub.lease(consumer, 1);
    const peerLease = await stub.leasePeer(consumer);
    expect(defaultLease?.records.map((record) => record.body)).toEqual([
      { topic: 'default', value: 1 },
    ]);
    expect(peerLease?.records.map((record) => record.body)).toEqual([
      { topic: 'peer', value: 1 },
    ]);

    await evictDurableObject(stub);
    const stubAfterEviction = objectFor(name);
    await expect(async () => {
      await stubAfterEviction.ackLease(consumer, peerLease!.batchId);
    }).rejects.toThrow(/is not held/);
    await stubAfterEviction.ackPeer(consumer, peerLease!.batchId);
    expect(await stubAfterEviction.cursorPeer(consumer)).toBe(1);
    expect(await stubAfterEviction.cursor(consumer)).toBeUndefined();
    expect(
      (await stubAfterEviction.readPeer(0)).records.map(
        (record) => record.body.topic
      )
    ).toEqual(['peer']);
    expect(
      (await stubAfterEviction.read(0, 1)).records.map(
        (record) => record.body.topic
      )
    ).toEqual(['default']);
  });

  it('stores a record larger than one SQLite row and flushes it whole', async () => {
    const name = crypto.randomUUID();
    const stub = objectFor(name);
    const topic = 'large\u{1F600}'.repeat(300_000);

    expect(
      await stub.append([
        { body: { topic, value: 1 } },
        { body: { topic: 'small', value: 2 } },
      ])
    ).toMatchObject({ success: true, value: [0, 1] });
    expect(await stub.countParts()).toBeGreaterThan(0);

    await evictDurableObject(stub);
    const revived = objectFor(name);
    const page = await revived.read(0);
    expect(page.records.map((record) => record.body)).toEqual([
      { topic, value: 1 },
      { topic: 'small', value: 2 },
    ]);

    const lease = await revived.lease('search', 2);

    if (!lease) {
      throw new Error('Expected a lease');
    }

    expect(lease.records[0]?.body.topic).toBe(topic);
    await revived.ackLease('search', lease.batchId);

    await revived.append(
      [3, 4, 5].map((value) => ({ body: { topic: 'small', value } }))
    );
    expect(await revived.trim()).toBe(2);
    expect(await revived.countParts()).toBe(0);
    expect((await revived.read(0, 1)).records[0]?.body.topic).toBe(topic);
  });
});
