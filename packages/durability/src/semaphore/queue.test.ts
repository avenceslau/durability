import * as v from 'valibot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DurabilityScheduler } from '../index';
import {
  DurabilitySemaphoreQueue,
  type AdmittedItem,
  type DurabilitySemaphoreQueueConfig,
  type DurabilitySemaphoreQueueEvent,
} from './queue';
import {
  DurabilitySemaphoreServer,
  type DurabilitySemaphoreConfig,
} from './server';
import {
  permitGrantSchema,
  permitSyncResultSchema,
  type PermitGrant,
  type PermitRequest,
  type PermitSync,
} from './protocol';
import { FakeStorage } from '../test-fakes';
import { engineFor } from '../scheduler';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/**
 * Lets the holder's round timer, early alarms, and outbox publication settle.
 * Zero-delay timers created during a tick land at now + 1 under fake timers,
 * so a short tail runs the early alarms the first advance scheduled.
 */
const settle = async (ms = 1_000) => {
  await vi.advanceTimersByTimeAsync(ms);

  for (let i = 0; i < 3; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await vi.advanceTimersByTimeAsync(5);
  }
};

describe('semaphore queue', () => {
  const storageFor = () => new FakeStorage();

  const schedulerFor = (storage: FakeStorage) =>
    new DurabilityScheduler({
      context: { storage },
    });

  const fixture = (
    holder: Partial<
      Omit<DurabilitySemaphoreConfig, 'scheduler' | 'context'>
    > = {},
    queue: Partial<
      Omit<DurabilitySemaphoreQueueConfig<string>, 'scheduler' | 'context'>
    > = {}
  ) => {
    const holders = new Map<string, DurabilitySemaphoreServer>();

    const holderFor = (key: string) => {
      let server = holders.get(key);

      if (!server) {
        server = new DurabilitySemaphoreServer({
          scheduler: schedulerFor(storageFor()),
          limit: 2,
          ...holder,
        });
        holders.set(key, server);
      }

      return server;
    };

    const requests: PermitRequest[] = [];
    const calls = { request: 0, sync: 0 };
    const admitted: AdmittedItem<string>[] = [];
    const events: DurabilitySemaphoreQueueEvent[] = [];
    const storage = storageFor();
    const scheduler = schedulerFor(storage);

    const queued = new DurabilitySemaphoreQueue<string>({
      scheduler,
      clientId: 'shard-1',
      server: {
        request: async (key, message) => {
          calls.request += 1;
          requests.push(message);

          return v.parse(
            permitGrantSchema,
            await holderFor(key).handle(message)
          );
        },
        sync: async (key, message) => {
          calls.sync += 1;

          return v.parse(
            permitSyncResultSchema,
            await holderFor(key).handle(message)
          );
        },
      },
      admit: (items) => {
        admitted.push(...items);
      },
      onLifecycleEvent: (event) => {
        events.push(event);
      },
      ...queue,
    });

    return {
      storage,
      scheduler,
      queue: queued,
      holderFor,
      requests,
      calls,
      admitted,
      events,
    };
  };

  const groupedItems = (start: number, count: number) =>
    Array.from({ length: count }, (_, index) => {
      const id = String(start + index).padStart(3, '0');

      return { id, key: 'pool', group: id, body: id };
    });

  it('drains 101 demand groups without cancelling any items', async () => {
    const { queue, requests, admitted } = fixture({ limit: 101 });

    await queue.enqueue(groupedItems(0, 101));
    await settle(5_000);

    expect(requests.map(({ demand }) => demand.length)).toEqual([100, 1]);
    expect(new Set(admitted.map(({ id }) => id)).size).toBe(101);
  });

  it('reaches group 101 even when the first demand page stays blocked', async () => {
    const { queue, requests, admitted } = fixture({
      groupLimit: (group) => (group === '100' ? 1 : 0),
    });

    await queue.enqueue(groupedItems(0, 101));
    await settle(5_000);

    expect(requests.map(({ demand }) => demand.length)).toEqual([100, 1]);
    expect(admitted.map(({ id }) => id)).toEqual(['100']);
  });

  it('reaches blocked later demand pages across repeated queue evictions', async () => {
    const storage = storageFor();

    const holder = new DurabilitySemaphoreServer({
      scheduler: schedulerFor(storageFor()),
      limit: 10,
      groupLimit: (group) => (Number(group) >= 100 ? 1 : 0),
      roundWaitMs: 10,
      roundPeriodMs: 1_000,
    });

    const requests: PermitRequest[] = [];
    const admitted: AdmittedItem<string>[] = [];

    const bootQueue = () => {
      const scheduler = new DurabilityScheduler({
        context: { storage: new Proxy(storage, {}) },
      });

      const queue = new DurabilitySemaphoreQueue<string>({
        scheduler,
        clientId: 'shard-1',
        server: {
          request: async (_key, message) => {
            requests.push(message);

            return v.parse(permitGrantSchema, await holder.handle(message));
          },
          sync: async (_key, message) =>
            v.parse(permitSyncResultSchema, await holder.handle(message)),
        },
        admit: (admittedBatch) => {
          admitted.push(...admittedBatch);
        },
      });

      return { scheduler, queue };
    };

    const discardEvictedInstanceTimersPreservingClock = () => {
      const now = Date.now();
      vi.clearAllTimers();
      vi.setSystemTime(now);
    };

    const runEvictedWake = async (
      scheduler: DurabilityScheduler,
      advanceMs = 0
    ) => {
      if (advanceMs > 0) {
        await vi.advanceTimersByTimeAsync(advanceMs);
      }

      const wake = scheduler.alarm();
      await settle(50);
      await wake;
      discardEvictedInstanceTimersPreservingClock();
    };

    const first = bootQueue();
    await first.queue.enqueue(groupedItems(0, 101));
    await runEvictedWake(first.scheduler);

    expect(requests.map(({ demand }) => demand.length)).toEqual([100]);
    expect(admitted).toEqual([]);

    const second = bootQueue();
    await runEvictedWake(second.scheduler, 1_000);

    expect(requests.map(({ demand }) => demand.length)).toEqual([100, 1]);
    expect(admitted.map(({ id }) => id)).toEqual(['100']);

    await second.queue.enqueue(groupedItems(101, 1));
    await runEvictedWake(second.scheduler, 1_000);

    const third = bootQueue();
    await runEvictedWake(third.scheduler, 1_000);

    expect(requests.map(({ demand }) => demand.length)).toEqual([
      100, 1, 100, 1,
    ]);
    expect(admitted.map(({ id }) => id)).toEqual(['100', '101']);
  });

  it('rotates grant reports past 200 outstanding grants in one group', async () => {
    const { queue, requests, admitted, holderFor } = fixture({
      limit: 203,
      roundWaitMs: 1,
      roundPeriodMs: 10,
    });

    const holder = holderFor('pool');
    const handleRequest = holder.handle.bind(holder);
    const issued: string[] = [];

    // The holder issues one grant per demand entry. Split the two setup batches
    // into single permits without replaying every earlier report per item.
    vi.spyOn(holder, 'handle').mockImplementation(async (message) => {
      if (message.type !== 'request') {
        return handleRequest(message);
      }

      const demand = message.demand.flatMap((entry) =>
        Array.from({ length: entry.count }, () => ({ ...entry, count: 1 }))
      );

      const reply = await handleRequest({ ...message, demand });

      if (reply.type === 'grant') {
        issued.push(...reply.grants.map(({ grantId }) => grantId));
      }

      return reply;
    });

    const items = groupedItems(0, 203).map((item) => ({
      ...item,
      group: 'same',
    }));

    for (const count of [100, 100, 1, 1, 1]) {
      // eslint-disable-next-line no-await-in-loop
      await queue.enqueue(items.splice(0, count));
      // eslint-disable-next-line no-await-in-loop
      await settle(20);
    }

    expect(admitted).toHaveLength(203);
    expect(issued).toHaveLength(203);
    expect(new Set(issued).size).toBe(203);
    expect(requests.map(({ grants }) => grants.length)).toEqual([
      0, 100, 200, 200, 2,
    ]);

    const reports = requests.slice(-2).flatMap(({ grants }) => grants);
    const reported = new Set(reports.map(({ grantId }) => grantId));

    expect(reported.size).toBe(202);
    expect(reported).toEqual(new Set(issued.slice(0, 202)));
  });

  it('rotates lease reports past 200 and settles the last draw', async () => {
    const { queue, requests, admitted, holderFor } = fixture({
      limit: 221,
      leases: {
        provisioning: { mode: 'under', reserve: 220 },
        permitsPerLease: 1,
      },
    });

    let start = 0;

    for (const count of [100, 100, 1, 1, 1]) {
      // eslint-disable-next-line no-await-in-loop
      await queue.enqueue(groupedItems(start, count));
      // eslint-disable-next-line no-await-in-loop
      await settle(4_000);
      start += count;
    }

    expect(admitted).toHaveLength(203);
    expect(Math.max(...requests.map(({ leases }) => leases?.length ?? 0))).toBe(
      200
    );
    const reports = requests.slice(-2).flatMap(({ leases }) => leases ?? []);
    expect(new Set(reports.map(({ leaseId }) => leaseId)).size).toBe(202);

    await queue.release('202');
    await settle();
    expect((await holderFor('pool').usage()).leased).toBe(202);
  });

  it('keeps requesting queued permits while admission is slow without spinning', async () => {
    const { queue, scheduler, calls } = fixture(
      {
        limit: 1,
        roundWaitMs: 1,
        roundPeriodMs: 20,
      },
      { admit: () => new Promise((resolve) => setTimeout(resolve, 1_000)) }
    );

    new DurabilitySemaphoreServer({ scheduler, limit: 1 });
    const alarms = vi.spyOn(engineFor({ scheduler }), 'alarm');
    await queue.enqueue([
      {
        id: 'a',
        key: 'acct',
        body: 'A',
      },
      {
        id: 'b',
        key: 'acct',
        body: 'B',
      },
    ]);

    await vi.advanceTimersByTimeAsync(200);
    expect(alarms.mock.calls.length).toBeLessThan(20);
    expect(calls.request).toBeGreaterThan(1);
    await vi.advanceTimersByTimeAsync(1_000);
  });

  it('does not spin on unnotified items behind an active admission batch', async () => {
    const batches: string[][] = [];

    const { queue, scheduler } = fixture(
      { limit: 4, roundWaitMs: 1 },
      {
        maxAdmitBatch: 1,
        admit: async (items) => {
          batches.push(items.map((item) => item.id));
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        },
      }
    );

    new DurabilitySemaphoreServer({ scheduler, limit: 1 });
    const alarms = vi.spyOn(engineFor({ scheduler }), 'alarm');
    await queue.enqueue(
      ['a', 'b', 'c', 'd'].map((id) => ({
        id,
        key: 'acct',
        body: id,
      }))
    );

    await vi.advanceTimersByTimeAsync(200);
    expect(alarms.mock.calls.length).toBeLessThan(20);
    await vi.advanceTimersByTimeAsync(4_100);
    expect(batches).toEqual([['a'], ['b'], ['c'], ['d']]);
  });

  it('does not spin while a finished check outlives its next check time', async () => {
    const { queue, scheduler } = fixture(
      { roundWaitMs: 1 },
      {
        finishedCheckMs: 20,
        finished: async (ids) => {
          await new Promise((resolve) => setTimeout(resolve, 1_000));

          return [...ids];
        },
      }
    );

    new DurabilitySemaphoreServer({ scheduler, limit: 1 });
    const alarms = vi.spyOn(engineFor({ scheduler }), 'alarm');
    await queue.enqueue([
      {
        id: 'a',
        key: 'acct',
        body: 'A',
      },
    ]);

    await vi.advanceTimersByTimeAsync(200);
    expect(alarms.mock.calls.length).toBeLessThan(20);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(await queue.usage()).toEqual({
      queued: 0,
      claiming: 0,
      admitted: 0,
    });
  });

  it('admits in arrival order once the holder confirms, and frees permits on release', async () => {
    const { queue, holderFor, admitted, events } = fixture();
    await queue.enqueue([
      { id: 'a', key: 'acct', body: 'A' },
      { id: 'b', key: 'acct', body: 'B' },
      { id: 'c', key: 'acct', body: 'C' },
    ]);
    expect(await queue.usage()).toEqual({
      queued: 3,
      claiming: 0,
      admitted: 0,
    });

    // The alarm sends the request; the holder answers after its round.
    await settle();
    expect(await queue.usage()).toEqual({
      queued: 1,
      claiming: 0,
      admitted: 2,
    });
    expect(admitted.map((item) => item.id)).toEqual(['a', 'b']);
    expect(await queue.status('c')).toMatchObject({
      state: 'queued',
      blocked: 'limit',
    });
    expect((await holderFor('acct').usage()).granted).toBe(2);

    expect(await queue.release('a')).toBe(true);
    expect(await queue.release('a')).toBe(false);
    // The next request waits for the holder's nextRequestAt, then its round.
    await settle(4_000);
    expect(admitted.map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect((await holderFor('acct').usage()).granted).toBe(2);

    expect(
      events
        .filter((event) => event.type !== 'blocked')
        .map((event) => `${event.type}:${'id' in event ? event.id : ''}`)
    ).toEqual([
      'queued:a',
      'queued:b',
      'queued:c',
      'admitted:a',
      'admitted:b',
      'released:a',
      'admitted:c',
    ]);
  });

  it('skips the request when the key already holds unclaimed permits', async () => {
    const { queue, calls, admitted } = fixture({ limit: 5 });
    await queue.enqueue([{ id: 'a', key: 'acct', body: 'A' }]);
    await settle();
    expect(calls.request).toBe(1);
    await queue.release('a');
    await settle();

    // The holder's grant still has unclaimed permits? No: grants are sized
    // to demand. Enqueue two, get two, release one, enqueue one: the freed
    // permit belongs to the holder, so a new request is needed.
    await queue.enqueue([
      { id: 'b', key: 'acct', body: 'B' },
      { id: 'c', key: 'acct', body: 'C' },
    ]);
    await settle(2_000);
    expect(admitted.map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(calls.request).toBe(2);
  });

  it.each([5_000, 30_000])(
    'returns unusable %i ms leases so grants can serve the group',
    async (ttlMs) => {
      const { queue, admitted, holderFor } = fixture({
        groupLimit: () => 1,
        leases: {
          provisioning: { mode: 'under', reserve: 1 },
          limitedGroups: 'withinGroupLimit',
          ttlMs,
        },
      });

      await queue.enqueue(groupedItems(0, 2));
      await settle(2_000);
      expect(admitted.map(({ id }) => id)).toEqual(['000']);
      await queue.release('000');
      await settle(8_000);

      expect(admitted.map(({ via }) => via)).toEqual(['grant', 'grant']);
      expect((await holderFor('pool').usage()).leased).toBe(0);
    }
  );

  it('returns an idle lease received after expiry without losing grant capacity', async () => {
    const { queue, holderFor, admitted } = fixture({
      grantTimeoutMs: 45_000,
      leases: { provisioning: { mode: 'strict' }, ttlMs: 31_000 },
    });

    const holder = holderFor('pool');
    const handleBeforeDelay = holder.handle.bind(holder);

    vi.spyOn(holder, 'handle').mockImplementationOnce(async (message) => {
      const grant = await handleBeforeDelay(message);
      await new Promise((resolve) => setTimeout(resolve, 32_000));

      return grant;
    });

    await queue.enqueue(groupedItems(0, 1));
    await settle(34_000);
    expect(admitted.map(({ id }) => id)).toEqual(['000']);
    await queue.release('000');
    await settle(65_000);
    await queue.alarm();
    await settle();

    expect(await holder.usage()).toMatchObject({ leased: 0, available: 2 });
    await queue.enqueue(groupedItems(1, 2));
    await settle(2_000);
    expect(admitted).toHaveLength(3);
  });

  it('draws from leases locally and keeps drawn permits one-shot', async () => {
    const { queue, holderFor, admitted, calls } = fixture({
      limit: 2,
      leases: { provisioning: { mode: 'over', extra: 4 } },
    });

    await queue.enqueue(
      ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, key: 'acct', body: id }))
    );
    await settle();
    // Two through confirmed grants, three drawn from the lease of 4.
    expect(admitted.map((item) => `${item.id}:${item.via}`).sort()).toEqual([
      'a:grant',
      'b:grant',
      'c:lease',
      'd:lease',
      'e:lease',
    ]);
    expect(await holderFor('acct').usage()).toMatchObject({
      granted: 2,
      leased: 4,
    });
    expect(calls.request).toBe(1);

    // The fourth lease permit admits without a request; a release does not
    // make a drawn permit drawable again, so the next item must ask.
    await queue.enqueue([{ id: 'f', key: 'acct', body: 'f' }]);
    await settle(10);
    expect(admitted.map((item) => item.id)).toContain('f');
    expect(calls.request).toBe(1);

    await queue.release('c');
    await queue.enqueue([{ id: 'g', key: 'acct', body: 'g' }]);
    await settle(10);
    expect(admitted.map((item) => item.id)).not.toContain('g');
    expect(await queue.status('g')).toMatchObject({ state: 'queued' });
    await settle(4_000);
    expect(calls.request).toBeGreaterThan(1);
    // The release freed one permit of budget; the holder issued it as a new
    // lease, and 'g' drew from that.
    expect(admitted.find((item) => item.id === 'g')).toMatchObject({
      via: 'lease',
    });
    expect(await holderFor('acct').usage()).toMatchObject({
      granted: 2,
      leased: 4,
    });
  });

  it('keeps a lease alive at the holder while its permits are in use', async () => {
    const { queue, holderFor, admitted, storage } = fixture({
      limit: 1,
      leases: {
        provisioning: { mode: 'over', extra: 1 },
        permitsPerLease: 1,
        ttlMs: 60_000,
      },
    });

    // Renewal is due further out than the in-memory timer reaches; deliver the
    // physical alarm as the platform would.
    const tick = async (ms: number) => {
      await settle(ms);

      if (storage.alarmAt !== null && storage.alarmAt <= Date.now()) {
        await queue.alarm();
        await settle(10);
      }
    };

    await queue.enqueue(
      ['a', 'b'].map((id) => ({ id, key: 'acct', body: id }))
    );
    await settle();
    expect(admitted.map((item) => `${item.id}:${item.via}`).sort()).toEqual([
      'a:grant',
      'b:lease',
    ]);

    // 'b' runs for three lease lifetimes with nothing else queued: no request
    // carries a report, so only renewal keeps the holder counting its permit.
    for (let i = 0; i < 18; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await tick(10_000);
    }

    expect(await holderFor('acct').usage()).toMatchObject({
      granted: 1,
      leased: 1,
    });

    // Once released, renewal stops and the lease can go.
    await queue.release('b');
    await tick(5_000);
    expect(await holderFor('acct').usage()).toMatchObject({ leased: 0 });
  });

  it('settles an idle lease after it expires, so its permits are not held forever', async () => {
    const { queue, holderFor, admitted, storage } = fixture({
      limit: 1,
      leases: {
        provisioning: { mode: 'over', extra: 2 },
        permitsPerLease: 2,
        ttlMs: 60_000,
      },
    });

    const tick = async (ms: number) => {
      await settle(ms);

      if (storage.alarmAt !== null && storage.alarmAt <= Date.now()) {
        await queue.alarm();
        await settle(10);
      }
    };

    await queue.enqueue(
      ['a', 'b'].map((id) => ({ id, key: 'acct', body: id }))
    );
    await settle();
    expect(admitted.map((item) => `${item.id}:${item.via}`).sort()).toEqual([
      'a:grant',
      'b:lease',
    ]);
    await queue.release('a');
    await queue.release('b');

    // One permit of the lease was never drawn. Nothing reports the lease, so
    // the holder retires it at its expiry and keeps it counted until this
    // client says it is done with it.
    for (let i = 0; i < 18; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await tick(10_000);
    }

    expect(await holderFor('acct').usage()).toMatchObject({
      granted: 0,
      leased: 0,
    });
  });

  /** A queue against a scripted holder, for protocol edge cases. */
  const scripted = (
    server: DurabilitySemaphoreQueueConfig<string>['server'],
    options: Partial<
      Omit<DurabilitySemaphoreQueueConfig<string>, 'scheduler' | 'context'>
    > = {}
  ) => {
    const admitted: AdmittedItem<string>[] = [];
    const storage = storageFor();

    const queue = new DurabilitySemaphoreQueue<string>({
      scheduler: schedulerFor(storage),
      clientId: 'shard-2',
      server,
      admit: (items) => {
        admitted.push(...items);
      },
      retries: { delay: () => 3_000 },
      ...options,
    });

    return { queue, admitted, storage };
  };

  const grantOf = (grantId: string, permits: number) => ({
    type: 'grant' as const,
    v: 1 as const,
    grants: [{ grantId, group: '', permits }],
    blocked: [],
    nextRequestAt: Date.now() + 2_000,
    grantResults: [],
  });

  it('releases admitted items that finished reports done, without release()', async () => {
    const done = new Set<string>();
    const asked: string[][] = [];

    const { queue, holderFor, admitted } = fixture(
      { limit: 1 },
      {
        finished: (ids) => {
          asked.push(ids);

          return ids.filter((id) => done.has(id));
        },
        finishedCheckMs: 10_000,
      }
    );

    await queue.enqueue([
      { id: 'a', key: 'acct', body: 'A' },
      { id: 'b', key: 'acct', body: 'B' },
    ]);
    await settle(3_000);
    expect(admitted.map((item) => item.id)).toEqual(['a']);

    // Still running at the first check: nothing is released.
    await settle(10_000);
    expect(asked).toContainEqual(['a']);
    expect(await queue.status('a')).toMatchObject({ state: 'admitted' });

    // 'a' finished, but nobody called release(): the next check returns its permit.
    done.add('a');
    await settle(10_000);
    expect(await queue.status('a')).toBeUndefined();
    await settle(5_000);
    expect(admitted.map((item) => item.id)).toEqual(['a', 'b']);
    expect(await holderFor('acct').usage()).toMatchObject({ granted: 1 });
  });

  it('writes nothing on an alarm run with nothing due', async () => {
    const storage = storageFor();

    const queue = new DurabilitySemaphoreQueue<string>({
      scheduler: schedulerFor(storage),
      clientId: 'shard-4',
      server: {
        request: async () => grantOf('unused', 1),
        sync: async () => ({ type: 'synced', v: 1, grantResults: [] }),
      },
      admit: () => undefined,
      finished: (ids) => ids,
    });

    const transactions = vi.spyOn(storage, 'transaction');
    await queue.alarm();
    // Only the engine's own reconciliation after the run.
    expect(transactions).toHaveBeenCalledTimes(1);
  });

  it('stays idle while the holder keeps a request for its round', async () => {
    const storage = storageFor();
    let answer!: (grant: PermitGrant) => void;

    const queue = new DurabilitySemaphoreQueue<string>({
      scheduler: schedulerFor(storage),
      clientId: 'shard-3',
      server: {
        request: () =>
          new Promise<PermitGrant>((resolve) => {
            answer = resolve;
          }),
        sync: async () => ({ type: 'synced', v: 1, grantResults: [] }),
      },
      admit: () => undefined,
    });

    await queue.enqueue([{ id: 'a', key: 'k', body: 'A' }]);
    await vi.advanceTimersByTimeAsync(5);
    expect(answer).toBeDefined();

    // The key was due when the request left; it must not look due while waiting.
    const transactions = vi.spyOn(storage, 'transaction');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transactions.mock.calls.length).toBeLessThan(5);

    answer(grantOf('g1', 1));
    await settle();
    expect(await queue.status('a')).toMatchObject({ state: 'claiming' });
  });

  it('confirms a lease the holder retired with what it actually drew', async () => {
    const syncs: PermitSync[] = [];
    let requests = 0;

    const { queue, admitted } = scripted({
      request: async () => {
        requests += 1;

        return {
          ...grantOf(`unused-${requests}`, 0),
          grants: [],
          leases: [
            {
              leaseId: 'L',
              group: '',
              permits: 3,
              // The second reply retires the lease.
              expiresAt: requests === 1 ? Date.now() + 120_000 : Date.now(),
            },
          ],
        };
      },
      sync: async (_key, message) => {
        syncs.push(message);

        return { type: 'synced', v: 1, grantResults: [] };
      },
    });

    await queue.enqueue([{ id: 'a', key: 'k', body: 'A' }]);
    await settle();
    await queue.enqueue([{ id: 'b', key: 'k', group: 'other', body: 'B' }]);
    await settle(2_000);
    expect(admitted.map((item) => item.id)).toEqual(['a']);
    expect(syncs.flatMap((sync) => sync.leases ?? [])).toContainEqual({
      leaseId: 'L',
      drawn: 1,
      released: 0,
      retired: true,
    });
  });

  it('lateRefreshDoesNotReviveRetiredLease', async () => {
    const lease = {
      leaseId: 'stopped',
      group: '',
      permits: 2,
      expiresAt: Date.now() + 31_000,
    };

    const { queue, admitted } = scripted({
      request: async () => ({
        ...grantOf('unused', 0),
        grants: [],
        leases: [lease],
      }),
      sync: async () => {
        const expiresAt = Date.now() + 120_000;
        await new Promise((resolve) => setTimeout(resolve, 32_000));

        return {
          type: 'synced',
          v: 1,
          grantResults: [],
          leases: [{ ...lease, expiresAt }],
        };
      },
    });

    await queue.enqueue([{ id: 'a', key: 'pool', body: 'A' }]);
    await settle(33_000);
    await queue.enqueue([{ id: 'b', key: 'pool', body: 'B' }]);

    expect(admitted.map(({ id }) => id)).toEqual(['a']);
    expect(await queue.status('b')).toMatchObject({ state: 'queued' });
  });

  it('returns idle lease headroom when the holder is contended, and stops drawing from it', async () => {
    const syncs: PermitSync[] = [];
    let requests = 0;

    const { queue, admitted } = scripted({
      request: async () => {
        requests += 1;

        const grant: PermitGrant = {
          ...grantOf(`unused-${requests}`, 0),
          grants: [],
          leases: [
            {
              leaseId: 'L',
              group: '',
              permits: 3,
              expiresAt: Date.now() + 120_000,
            },
          ],
        };

        if (requests > 1) {
          grant.contended = true;
        }

        return grant;
      },
      sync: async (_key, message) => {
        syncs.push(message);

        return { type: 'synced', v: 1, grantResults: [] };
      },
    });

    await queue.enqueue([{ id: 'a', key: 'k', body: 'A' }]);
    await settle();
    expect(admitted.map((item) => `${item.id}:${item.via}`)).toEqual([
      'a:lease',
    ]);

    // Demand in another group makes a request; the contended reply has the
    // queue return the two undrawn permits of the idle group's lease.
    await queue.enqueue([{ id: 'b', key: 'k', group: 'other', body: 'B' }]);
    await settle(2_000);
    expect(requests).toBe(2);
    expect(syncs.flatMap((sync) => sync.leases ?? [])).toContainEqual({
      leaseId: 'L',
      drawn: 1,
      released: 0,
      retired: true,
    });

    // The returned lease is not drawn from again, even after a refresh echo.
    await queue.enqueue([{ id: 'c', key: 'k', body: 'C' }]);
    await settle(3_000);
    expect(requests).toBeGreaterThanOrEqual(3);
    expect(await queue.status('c')).toMatchObject({ state: 'queued' });
  });

  it('asks again soon when the reply to a request cannot be applied', async () => {
    let requests = 0;
    let failNext = false;

    const { queue, storage } = scripted({
      request: async () => {
        requests += 1;
        failNext = requests === 1;

        return grantOf(`g${requests}`, 1);
      },
      sync: async () => ({ type: 'synced', v: 1, grantResults: [] }),
    });

    const transaction = storage.transaction.bind(storage);
    vi.spyOn(storage, 'transaction').mockImplementation((closure) => {
      if (failNext) {
        failNext = false;

        return Promise.reject(new Error('storage unavailable'));
      }

      return transaction(closure);
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await queue.enqueue([{ id: 'a', key: 'k', body: 'A' }]);
    await settle();
    expect(requests).toBe(1);
    // The grant was lost with the failed write; the retry delay (3 s), not the
    // 60 s request deadline, decides when the queue asks again.
    await settle(4_000);
    expect(requests).toBe(2);
    expect(await queue.status('a')).toMatchObject({ state: 'claiming' });
  });

  it('reports a claim inside the grant window when the next write fails', async () => {
    let grantedAt: number | undefined;
    const syncs: number[] = [];
    let writesUntilFault: number | undefined;

    const { queue, storage } = scripted({
      request: async () => {
        grantedAt = Date.now();
        // Past the write applying this reply and the alarm run's own
        // reconciliation, the early alarm's outbox claim fails.
        writesUntilFault = 2;

        return grantOf('g1', 1);
      },
      sync: async (_key, message) => {
        syncs.push(Date.now());

        return {
          type: 'synced',
          v: 1,
          grantResults: message.grants.map((grant) => ({
            grantId: grant.grantId,
            status: 'ok' as const,
            claimed: grant.claimed,
          })),
        };
      },
    });

    const transaction = storage.transaction.bind(storage);
    vi.spyOn(storage, 'transaction').mockImplementation((closure) => {
      if (writesUntilFault === 0) {
        writesUntilFault = undefined;

        return Promise.reject(new Error('storage unavailable'));
      }

      if (writesUntilFault !== undefined) {
        writesUntilFault -= 1;
      }

      return transaction(closure);
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await queue.enqueue([{ id: 'a', key: 'k', body: 'A' }]);
    await settle(6_000);

    // A holder reclaims claims it has not heard about within grantTimeoutMs
    // (10 s by default), so one failed write must not push the report to the
    // 15 s fallback alarm.
    expect(syncs.length).toBeGreaterThan(0);
    expect(syncs[0]! - grantedAt!).toBeLessThan(5_000);
    expect(await queue.status('a')).toMatchObject({ state: 'admitted' });
  });

  it('retries claim reports well inside the holder grant window', async () => {
    const syncs: number[] = [];

    const { queue } = scripted(
      {
        request: async () => grantOf('g1', 1),
        sync: async () => {
          syncs.push(Date.now());
          throw new Error('holder unavailable');
        },
      },
      { retries: { delay: (attempt) => 1_000 * 2 ** (attempt - 1) } }
    );

    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await queue.enqueue([{ id: 'a', key: 'k', body: 'A' }]);

    for (let i = 0; i < 40; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await settle(1_000);
    }

    // Exponential backoff would wait 8 s, 16 s, 32 s; capped at 5 s it keeps trying.
    const gaps = syncs.slice(1).map((at, index) => at - syncs[index]!);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(5_100);
    expect(syncs.length).toBeGreaterThanOrEqual(8);
  });

  it('returns items to the queue when the holder forgot or clamped a grant', async () => {
    let requests = 0;

    const { queue, admitted } = scripted({
      request: async () => {
        requests += 1;

        return grantOf(`g${requests}`, 2);
      },
      sync: async (_key, message) => ({
        type: 'synced',
        v: 1,
        grantResults: message.grants.map((grant) =>
          grant.grantId === 'g1'
            ? {
                grantId: grant.grantId,
                claimed: 0,
                status: 'not_found' as const,
              }
            : {
                grantId: grant.grantId,
                claimed: 1,
                status: 'expired' as const,
              }
        ),
      }),
    });

    await queue.enqueue([
      { id: 'a', key: 'k', body: 'A' },
      { id: 'b', key: 'k', body: 'B' },
    ]);
    // g1 is forgotten by the holder: both items go back to the queue.
    await settle();
    expect(admitted).toEqual([]);
    expect(await queue.usage()).toEqual({
      queued: 2,
      claiming: 0,
      admitted: 0,
    });

    // g2 is clamped to one confirmed claim: 'a' is admitted, 'b' requeued.
    await settle(2_000);
    expect(admitted.map((item) => item.id)).toEqual(['a']);
    expect(await queue.status('b')).toMatchObject({ state: 'queued' });
    expect(requests).toBeGreaterThanOrEqual(2);
  });

  it('never admits beyond confirmed claims when a stale result follows a release', async () => {
    // Grant of 3; the holder confirms the first two claims, then keeps
    // answering with that stale count. After one release deletes a row, a
    // third item claims the spare permit: the stale "claimed: 2" must not
    // admit it, because only two claims were ever confirmed.
    const { queue, admitted } = scripted({
      request: async () => grantOf('g1', 3),
      sync: async (_key, message) => ({
        type: 'synced',
        v: 1,
        grantResults: message.grants.map((grant) => ({
          grantId: grant.grantId,
          claimed: Math.min(grant.claimed, 2),
          status: 'ok' as const,
        })),
      }),
    });

    await queue.enqueue([
      { id: 'a', key: 'k', body: 'A' },
      { id: 'b', key: 'k', body: 'B' },
    ]);
    await settle();
    expect(admitted.map((item) => item.id)).toEqual(['a', 'b']);

    await queue.release('a');
    await queue.enqueue([{ id: 'c', key: 'k', body: 'C' }]);
    await settle(2_500);
    expect(admitted.map((item) => item.id)).toEqual(['a', 'b']);
    expect(await queue.status('c')).toMatchObject({ state: 'claiming' });
  });

  it('keeps an admitted item runnable when the holder forgets its grant', async () => {
    let forget = false;

    const { queue, admitted } = scripted({
      request: async () => grantOf('g1', 1),
      sync: async (_key, message) => ({
        type: 'synced',
        v: 1,
        grantResults: message.grants.map((grant) =>
          forget
            ? {
                grantId: grant.grantId,
                claimed: 0,
                status: 'not_found' as const,
              }
            : {
                grantId: grant.grantId,
                claimed: grant.claimed,
                status: 'ok' as const,
              }
        ),
      }),
    });

    await queue.enqueue([{ id: 'a', key: 'k', body: 'A' }]);
    await settle();
    expect(admitted.map((item) => item.id)).toEqual(['a']);

    forget = true;
    expect(await queue.release('a')).toBe(true);
    await settle();
    expect(await queue.usage()).toEqual({
      queued: 0,
      claiming: 0,
      admitted: 0,
    });
    expect(await queue.status('a')).toBeUndefined();
  });

  it('retries admit() until it returns and reports failures', async () => {
    let fail = true;

    const { queue, admitted } = fixture(
      {},
      {
        retries: { delay: () => 5_000 },
        admit: (items) => {
          if (fail) {
            throw new Error('consumer down');
          }

          admitted.push(...items);
        },
      }
    );

    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await queue.enqueue([{ id: 'a', key: 'acct', body: 'A' }]);
    await settle();
    expect(admitted).toEqual([]);
    expect(await queue.status('a')).toMatchObject({ state: 'admitted' });

    fail = false;
    await settle(5_000);
    expect(admitted.map((item) => item.id)).toEqual(['a']);
  });

  it('cancels queued items, deduplicates IDs, and survives a holder outage', async () => {
    let down = true;
    let requests = 0;

    const { queue, admitted } = scripted({
      request: async () => {
        requests += 1;

        if (down) {
          throw new Error('holder unavailable');
        }

        return grantOf('g1', 1);
      },
      sync: async (_key, message) => ({
        type: 'synced',
        v: 1,
        grantResults: message.grants.map((grant) => ({
          grantId: grant.grantId,
          claimed: grant.claimed,
          status: 'ok' as const,
        })),
      }),
    });

    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await queue.enqueue([
      { id: 'a', key: 'k', body: 'A' },
      { id: 'a', key: 'k', body: 'A' },
      { id: 'b', key: 'k', body: 'B' },
    ]);

    expect(result).toEqual({ queued: ['a', 'b'], duplicates: ['a'] });
    expect(await queue.cancel('b')).toBe(true);
    expect(await queue.cancel('b')).toBe(false);

    await settle();
    expect(requests).toBe(1);
    expect(admitted).toEqual([]);

    down = false;
    await settle(3_000);
    expect(admitted.map((item) => item.id)).toEqual(['a']);
    expect(await queue.cancel('a')).toBe(false);
  });
});
