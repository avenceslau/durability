import * as v from 'valibot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DurabilityScheduler } from '../index';
import { SemaphoreClient, type SemaphoreClientConfig } from './client';
import {
  permitGrantSchema,
  permitSyncResultSchema,
  type PermitGrant,
  type PermitRequest,
  type SemaphoreResponse,
} from './protocol';
import {
  DurabilitySemaphoreServer,
  type DurabilitySemaphoreConfig,
} from './server';
import type { DurabilitySemaphoreEvent } from './round';
import type { SemaphoreProvisioning } from './provisioning';
import { contextFor, FakeStorage } from '../test-fakes';

/** What an RPC peer can send without following the protocol. */
type PeerMessage = { type: string };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const request = (
  clientId: string,
  demand: PermitRequest['demand'],
  grants: PermitRequest['grants'] = []
): PermitRequest => ({ type: 'request', v: 1, clientId, demand, grants });

/** A request from a client that accepts leases. */
const leasing = (
  clientId: string,
  demand: PermitRequest['demand'],
  leases: NonNullable<PermitRequest['leases']> = []
): PermitRequest => ({
  type: 'request',
  v: 1,
  clientId,
  demand,
  grants: [],
  leases,
});

const leased = (response: Pick<PermitGrant, 'leases'>) =>
  (response.leases ?? []).map(({ group, permits, expiresAt }) => ({
    group,
    permits,
    retired: expiresAt <= Date.now(),
  }));

const given = (grant: PermitGrant) =>
  grant.grants.map(({ group, permits }) => ({ group, permits }));

describe('semaphore', () => {
  const fixture = (
    options: Partial<
      Omit<DurabilitySemaphoreConfig, 'scheduler' | 'context'>
    > = {}
  ) => {
    const storage = new FakeStorage();

    const scheduler = new DurabilityScheduler({
      context: { storage },
    });

    const events: DurabilitySemaphoreEvent[] = [];

    const semaphore = new DurabilitySemaphoreServer({
      scheduler,
      limit: 10,
      onLifecycleEvent: (event) => {
        events.push(event);
      },
      ...options,
    });

    const grantOf = async (message: PermitRequest) =>
      v.parse(permitGrantSchema, await semaphore.handle(message));

    /** Sends a request and runs the round it joins. */
    const round = async (...requests: PermitRequest[]) => {
      const replies = requests.map((message) => grantOf(message));
      await vi.advanceTimersByTimeAsync(2_000);

      return Promise.all(replies);
    };

    return { storage, scheduler, semaphore, events, round, grantOf };
  };

  it.each<SemaphoreProvisioning>([
    { mode: 'under', reserve: 0.5 },
    { mode: 'over', extra: 0.5 },
    { mode: 'under', reserve: 2 ** 53 },
    { mode: 'over', extra: 2 ** 53 },
  ])('rejects invalid absolute provisioning: %j', (provisioning) => {
    expect(() => fixture({ leases: { provisioning } })).toThrow(/safe integer/);
  });

  it.each<SemaphoreProvisioning>([
    { mode: 'under', reserve: { ratio: Number.MAX_VALUE } },
    { mode: 'over', extra: Number.MAX_SAFE_INTEGER },
  ])('rejects unsafe static budgets at construction: %j', (provisioning) => {
    expect(() => fixture({ limit: 2, leases: { provisioning } })).toThrow(
      /safe integer/
    );
  });

  it.each([Number.MAX_SAFE_INTEGER, { ratio: Number.MAX_VALUE }])(
    'rejects unsafe combined capacity for extra %j before allocation',
    async (extra) => {
      const { semaphore } = fixture({
        limit: () => 2,
        leases: { provisioning: { mode: 'over', extra } },
      });

      await expect(semaphore.usage()).rejects.toThrow(/safe integer/);

      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await expect(
        Promise.all([
          semaphore.handle(
            leasing('a', [{ group: 'g', count: 2, oldestAt: 1 }])
          ),
          vi.advanceTimersByTimeAsync(1_000),
        ])
      ).rejects.toThrow(/safe integer/);
    }
  );

  it('allocates one round in arrival order and attributes the limit', async () => {
    const { semaphore, round, events } = fixture();
    const start = Date.now();

    const [late, early] = await round(
      request('late', [{ group: 'g', count: 6, oldestAt: 200 }]),
      request('early', [{ group: 'g', count: 6, oldestAt: 100 }])
    );

    expect(given(early!)).toEqual([{ group: 'g', permits: 6 }]);
    expect(given(late!)).toEqual([{ group: 'g', permits: 4 }]);
    expect(late!.blocked).toEqual([{ group: 'g', reason: 'limit' }]);
    // The round ran after roundWaitMs; the next may start roundPeriodMs later.
    expect(early!.nextRequestAt).toBe(start + 1_000 + 2_000);
    expect(await semaphore.usage()).toMatchObject({
      limit: 10,
      granted: 10,
      available: 0,
    });
    expect(events.map((event) => event.type)).toEqual(['round', 'blocked']);
    expect(events[1]).toMatchObject({
      group: 'g',
      reason: 'limit',
      count: 2,
    });
  });

  it('checks the group limit before the shared limit and fails closed on errors', async () => {
    const { round } = fixture({
      groupLimit: (group) => {
        if (group === 'broken') {
          throw new Error('lookup failed');
        }

        return group === 'small' ? 2 : undefined;
      },
      canGrant: (group) => group !== 'denied',
    });

    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const [grant] = await round(
      request('c', [
        { group: 'small', count: 5, oldestAt: 1 },
        { group: 'broken', count: 1, oldestAt: 2 },
        { group: 'denied', count: 1, oldestAt: 3 },
        { group: 'open', count: 20, oldestAt: 4 },
      ])
    );

    expect(given(grant!)).toEqual([
      { group: 'small', permits: 2 },
      { group: 'open', permits: 8 },
    ]);
    expect(grant!.blocked).toEqual([
      { group: 'small', reason: 'group_limit' },
      { group: 'broken', reason: 'limit_resolution_error' },
      { group: 'denied', reason: 'not_permitted' },
      { group: 'open', reason: 'limit' },
    ]);
  });

  it('applies claim and release reports as clamped high-water marks', async () => {
    const { semaphore, round } = fixture();

    const [grant] = await round(
      request('c', [{ group: 'g', count: 4, oldestAt: 1 }])
    );

    const grantId = grant!.grants[0]!.grantId;

    const sync = (clientId: string, claimed: number, released: number) =>
      semaphore.handle({
        type: 'sync',
        v: 1,
        clientId,
        grants: [{ grantId, claimed, released }],
      });

    await expect(sync('c', 3, 1)).resolves.toMatchObject({
      grantResults: [{ grantId, claimed: 3, status: 'ok' }],
    });
    // A replayed or stale report moves nothing backwards.
    await expect(sync('c', 2, 0)).resolves.toMatchObject({
      grantResults: [{ grantId, claimed: 3, status: 'ok' }],
    });
    // Releases are bounded by claims, claims by permits.
    await expect(sync('c', 9, 9)).resolves.toMatchObject({
      grantResults: [{ grantId, claimed: 4, status: 'ok' }],
    });
    expect((await semaphore.usage()).granted).toBe(0);
    await expect(sync('c', 4, 4)).resolves.toMatchObject({
      grantResults: [{ grantId, status: 'not_found' }],
    });
    await expect(sync('other', 1, 0)).resolves.toMatchObject({
      grantResults: [{ grantId, claimed: 0, status: 'not_found' }],
    });
  });

  it('reclaims unclaimed permits after the grant timeout', async () => {
    const { semaphore, round, events } = fixture({
      grantTimeoutMs: 5_000,
    });

    const [grant] = await round(
      request('c', [{ group: 'g', count: 4, oldestAt: 1 }])
    );

    const grantId = grant!.grants[0]!.grantId;
    await semaphore.handle({
      type: 'sync',
      v: 1,
      clientId: 'c',
      grants: [{ grantId, claimed: 1, released: 0 }],
    });
    vi.setSystemTime(Date.now() + 5_000);
    await semaphore.alarm();
    expect(await semaphore.usage()).toMatchObject({
      granted: 1,
      available: 9,
    });
    expect(events[events.length - 1]).toMatchObject({
      type: 'grant_reclaimed',
      grantId,
      permits: 3,
    });

    // A late claim beyond the reclaimed permits is clamped and flagged.
    await expect(
      semaphore.handle({
        type: 'sync',
        v: 1,
        clientId: 'c',
        grants: [{ grantId, claimed: 3, released: 0 }],
      })
    ).resolves.toMatchObject({
      grantResults: [{ grantId, claimed: 1, status: 'expired' }],
    });
  });

  it('frees reported releases before allocating in the same round', async () => {
    const { round } = fixture({ limit: 4 });

    const [first] = await round(
      request('a', [{ group: 'g', count: 4, oldestAt: 1 }])
    );

    const grantId = first!.grants[0]!.grantId;

    const [second] = await round(
      request(
        'a',
        [{ group: 'g', count: 2, oldestAt: 2 }],
        [{ grantId, claimed: 4, released: 3 }]
      )
    );

    expect(given(second!)).toEqual([{ group: 'g', permits: 2 }]);
    expect(second!.grantResults).toEqual([
      { grantId, claimed: 4, status: 'ok' },
    ]);
  });

  it('coalesces requests into rounds no closer than the period', async () => {
    const { grantOf } = fixture({
      roundWaitMs: 1_000,
      roundPeriodMs: 3_000,
    });

    const first = grantOf(
      request('a', [{ group: 'g', count: 1, oldestAt: 1 }])
    );

    await vi.advanceTimersByTimeAsync(500);

    const second = grantOf(
      request('b', [{ group: 'g', count: 1, oldestAt: 2 }])
    );

    await vi.advanceTimersByTimeAsync(500);
    const roundAt = Date.now();
    expect((await first).nextRequestAt).toBe(roundAt + 3_000);
    expect((await second).nextRequestAt).toBe(roundAt + 3_000);

    const third = grantOf(
      request('c', [{ group: 'g', count: 1, oldestAt: 3 }])
    );

    let settled = false;
    void third.finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await third).nextRequestAt).toBe(roundAt + 6_000);
  });

  it('never overlaps rounds when limit resolution is slow', async () => {
    let resolveLimit!: (limit: number) => void;

    const { semaphore, grantOf } = fixture({
      roundWaitMs: 100,
      roundPeriodMs: 100,
      limit: () =>
        new Promise<number>((resolve) => {
          resolveLimit = resolve;
        }),
    });

    const first = grantOf(
      request('a', [{ group: 'g', count: 1, oldestAt: 1 }])
    );

    await vi.advanceTimersByTimeAsync(100);

    // The round is now awaiting limit(); this request must join the next round.
    const second = grantOf(
      request('b', [{ group: 'g', count: 1, oldestAt: 2 }])
    );

    await vi.advanceTimersByTimeAsync(1_000);
    let secondSettled = false;
    void second.finally(() => {
      secondSettled = true;
    });
    expect(secondSettled).toBe(false);

    resolveLimit(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(given(await first)).toEqual([{ group: 'g', permits: 1 }]);
    await vi.advanceTimersByTimeAsync(100);
    resolveLimit(1);
    await vi.advanceTimersByTimeAsync(0);
    expect((await second).blocked).toEqual([{ group: 'g', reason: 'limit' }]);
    expect((await second).nextRequestAt).toBeGreaterThan(
      (await first).nextRequestAt
    );
    const usage = semaphore.usage();
    resolveLimit(1);
    expect((await usage).granted).toBe(1);
  });

  it('handles more grants than one storage page', async () => {
    const { semaphore, round } = fixture({ limit: 300 });

    const clients = Array.from({ length: 130 }, (_, index) =>
      request(`client-${String(index).padStart(3, '0')}`, [
        { group: 'g', count: 1, oldestAt: index },
      ])
    );

    const grants = await round(...clients);
    expect(grants.every((grant) => grant.grants.length === 1)).toBe(true);
    expect((await semaphore.usage()).granted).toBe(130);

    // Release half; the rest stays outstanding.
    for (const [index, grant] of grants.entries()) {
      if (index % 2 === 0) {
        // eslint-disable-next-line no-await-in-loop
        await semaphore.handle({
          type: 'sync',
          v: 1,
          clientId: clients[index]!.clientId,
          grants: [
            { grantId: grant.grants[0]!.grantId, claimed: 1, released: 1 },
          ],
        });
      }
    }

    expect((await semaphore.usage()).granted).toBe(65);
  });

  it('rejects malformed messages and failed rounds', async () => {
    const { semaphore } = fixture({
      limit: (): number => {
        throw new Error('limit unavailable');
      },
    });

    const nonsense: PeerMessage = { type: 'nonsense' };

    const peer: { handle(message: PeerMessage): Promise<SemaphoreResponse> } =
      semaphore;

    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(peer.handle(nonsense)).rejects.toThrow(
      'Malformed semaphore message'
    );
    await expect(
      semaphore.handle(
        request(
          'a',
          Array.from({ length: 101 }, (_, index) => ({
            group: `g${index}`,
            count: 1,
            oldestAt: 1,
          }))
        )
      )
    ).rejects.toThrow('Malformed semaphore message');

    await expect(
      Promise.all([
        semaphore.handle(request('a', [{ group: 'g', count: 1, oldestAt: 1 }])),
        vi.advanceTimersByTimeAsync(1_000),
      ])
    ).rejects.toThrow('limit unavailable');
  });

  describe('leases', () => {
    it('over: leases come from a budget above the limit', async () => {
      const { semaphore, round } = fixture({
        limit: 2,
        leases: { provisioning: { mode: 'over', extra: 4 } },
      });

      const [first] = await round(
        leasing('a', [{ group: 'g', count: 5, oldestAt: 1 }])
      );

      expect(given(first!)).toEqual([{ group: 'g', permits: 2 }]);
      expect(leased(first!)).toEqual([
        { group: 'g', permits: 4, retired: false },
      ]);
      expect(await semaphore.usage()).toMatchObject({
        granted: 2,
        leased: 4,
        available: 0,
      });

      // Budget exhausted on both sides; a client without lease support gets nothing extra.
      const [second] = await round(
        request('b', [{ group: 'g', count: 1, oldestAt: 2 }])
      );

      expect(given(second!)).toEqual([]);
      expect(second!.leases).toBeUndefined();
    });

    it('under: preserves one grant permit even when the reserve exceeds the limit', async () => {
      const { round } = fixture({
        limit: 2,
        leases: { provisioning: { mode: 'under', reserve: 3 } },
      });

      const [reply] = await round(
        leasing('a', [{ group: 'g', count: 2, oldestAt: 1 }])
      );

      expect(given(reply!)).toEqual([{ group: 'g', permits: 1 }]);
      expect(leased(reply!)).toEqual([
        { group: 'g', permits: 1, retired: false },
      ]);
    });

    it('under: a reserve inside the limit is kept for leases', async () => {
      const { semaphore, round } = fixture({
        limit: 10,
        leases: { provisioning: { mode: 'under', reserve: 4 } },
      });

      const [grant] = await round(
        leasing('a', [{ group: 'g', count: 10, oldestAt: 1 }])
      );

      expect(given(grant!)).toEqual([{ group: 'g', permits: 6 }]);
      expect(leased(grant!)).toEqual([
        { group: 'g', permits: 4, retired: false },
      ]);
      expect(await semaphore.usage()).toMatchObject({
        limit: 10,
        granted: 6,
        leased: 4,
        available: 0,
      });
    });

    it.each([
      { mode: 'under', reserve: 2 },
      { mode: 'over', extra: { ratio: 1 } },
    ] satisfies SemaphoreProvisioning[])(
      '$mode: outstanding leases leave no room for grants after a limit reduction',
      async (provisioning) => {
        let limit = 2;

        const { semaphore, round, events } = fixture({
          limit: () => limit,
          leases: { provisioning },
        });

        const [first] = await round(
          leasing('a', [{ group: 'old', count: 2, oldestAt: 1 }])
        );

        const grant = first!.grants[0]!;
        const lease = first!.leases![0]!;
        const ceiling = provisioning.mode === 'under' ? 1 : 2;
        expect(lease.permits).toBe(ceiling);

        await semaphore.handle({
          type: 'sync',
          v: 1,
          clientId: 'a',
          grants: [
            {
              grantId: grant.grantId,
              claimed: grant.permits,
              released: grant.permits,
            },
          ],
          leases: [{ leaseId: lease.leaseId, drawn: ceiling, released: 0 }],
        });

        limit = 1;
        const before = await semaphore.usage();
        const demand = request('b', [{ group: 'new', count: 1, oldestAt: 2 }]);
        const [blocked] = await round(demand);

        expect(given(blocked!)).toEqual([]);
        expect(before).toMatchObject({
          granted: 0,
          leased: ceiling,
          available: 0,
        });
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'round',
            granted: 0,
            usage: expect.objectContaining({ available: 0, leased: ceiling }),
          })
        );

        const [, admitted] = await round(
          leasing(
            'a',
            [],
            [{ leaseId: lease.leaseId, drawn: ceiling, released: 1 }]
          ),
          demand
        );

        expect(given(admitted!)).toEqual([{ group: 'new', permits: 1 }]);
      }
    );

    it('under: existing grants constrain new leases even when the reserve is unused', async () => {
      let limit = 3;

      const { semaphore, round } = fixture({
        limit: () => limit,
        leases: { provisioning: { mode: 'under', reserve: 1 } },
      });

      const [first] = await round(
        request('a', [{ group: 'old', count: 2, oldestAt: 1 }])
      );

      const grantId = first!.grants[0]!.grantId;

      await semaphore.handle({
        type: 'sync',
        v: 1,
        clientId: 'a',
        grants: [{ grantId, claimed: 2, released: 0 }],
      });

      limit = 2;
      const demand = leasing('b', [{ group: 'new', count: 1, oldestAt: 2 }]);
      const [blocked] = await round(demand);
      expect(leased(blocked!)).toEqual([]);
      expect(given(blocked!)).toEqual([]);
      expect(await semaphore.usage()).toMatchObject({ granted: 2, leased: 0 });

      const [, admitted] = await round(
        request('a', [], [{ grantId, claimed: 2, released: 1 }]),
        demand
      );

      expect(leased(admitted!)).toEqual([
        { group: 'new', permits: 1, retired: false },
      ]);
    });

    it('does not increase inherited excess while a retired lease awaits confirmation', async () => {
      let limit = 3;

      const { semaphore, round } = fixture({
        limit: () => limit,
        leases: { provisioning: { mode: 'under', reserve: 2 } },
      });

      const [first] = await round(
        leasing('a', [{ group: 'old', count: 1, oldestAt: 1 }])
      );

      const grantId = first!.grants[0]!.grantId;
      const leaseId = first!.leases![0]!.leaseId;
      limit = 1;

      const [retired, blocked] = await round(
        {
          ...leasing('a', [], [{ leaseId, drawn: 1, released: 0 }]),
          grants: [{ grantId, claimed: 1, released: 1 }],
        },
        request('b', [{ group: 'new', count: 1, oldestAt: 2 }])
      );

      expect(leased(retired!)).toEqual([
        { group: 'old', permits: 2, retired: true },
      ]);
      expect(given(blocked!)).toEqual([]);
      expect(await semaphore.usage()).toMatchObject({
        granted: 0,
        leased: 2,
        available: 0,
      });
    });

    it('strict: an unknown lease consumes grant room only in the reporting round', async () => {
      const { round, events } = fixture({
        limit: 2,
        leases: { provisioning: { mode: 'strict' } },
      });

      const demand = request('b', [{ group: 'g', count: 2, oldestAt: 1 }]);

      const [, partial] = await round(
        leasing('a', [], [{ leaseId: 'forgotten', drawn: 2, released: 1 }]),
        demand
      );

      expect(given(partial!)).toEqual([{ group: 'g', permits: 1 }]);
      expect(events[0]).toMatchObject({
        type: 'round',
        usage: { granted: 1, available: 0 },
      });

      const [next] = await round(demand);
      expect(given(next!)).toEqual([{ group: 'g', permits: 1 }]);
    });

    it('strict: grants and lease footprint share the limit, grants first', async () => {
      const { semaphore, round } = fixture({
        limit: 10,
        leases: { provisioning: { mode: 'strict' } },
      });

      const [first] = await round(
        leasing('a', [{ group: 'g', count: 7, oldestAt: 1 }])
      );

      expect(given(first!)).toEqual([{ group: 'g', permits: 7 }]);
      expect(leased(first!)).toEqual([
        { group: 'g', permits: 3, retired: false },
      ]);
      const leaseId = first!.leases![0]!.leaseId;

      // The lease's footprint is reserved: nothing left for another client.
      const [second] = await round(
        leasing('b', [{ group: 'g', count: 1, oldestAt: 2 }])
      );

      expect(given(second!)).toEqual([]);
      expect(second!.blocked).toEqual([{ group: 'g', reason: 'limit' }]);

      // Fully releasing the lease frees its footprint in the same round: b
      // gets its grant, and a lease from what is left.
      const [third, fourth] = await round(
        leasing('a', [], [{ leaseId, drawn: 3, released: 3 }]),
        leasing('b', [{ group: 'g', count: 1, oldestAt: 2 }])
      );

      expect(leased(third!)).toEqual([
        { group: 'g', permits: 3, retired: true },
      ]);
      expect(given(fourth!)).toEqual([{ group: 'g', permits: 1 }]);
      expect(leased(fourth!)).toEqual([
        { group: 'g', permits: 2, retired: false },
      ]);
      expect(await semaphore.usage()).toMatchObject({
        granted: 8,
        leased: 2,
        available: 0,
      });
    });

    it('heartbeats leases, retires silent ones without forgetting them, and charges unknown ones', async () => {
      const { semaphore, round } = fixture({
        limit: 1,
        leases: { provisioning: { mode: 'over', extra: 4 }, ttlMs: 5_000 },
      });

      const [first] = await round(
        leasing('a', [{ group: 'g', count: 3, oldestAt: 1 }])
      );

      const leaseId = first!.leases![0]!.leaseId;
      expect(leased(first!)).toEqual([
        { group: 'g', permits: 4, retired: false },
      ]);

      // A report within the TTL refreshes it (the lease was issued 1s ago).
      vi.setSystemTime(Date.now() + 3_000);

      const refreshed = v.parse(
        permitSyncResultSchema,
        await semaphore.handle({
          type: 'sync',
          v: 1,
          clientId: 'a',
          grants: [],
          leases: [{ leaseId, drawn: 2, released: 0 }],
        })
      );

      expect(refreshed.leases![0]!.expiresAt).toBe(Date.now() + 5_000);

      // Silence past the TTL retires it, but its client may be cut off with
      // work running: the whole lease stays counted and nothing is re-leased.
      vi.setSystemTime(Date.now() + 6_000);

      const [stale, waiting] = await round(
        leasing('a', [], [{ leaseId, drawn: 2, released: 0 }]),
        leasing('b', [{ group: 'g', count: 1, oldestAt: 3 }])
      );

      expect(leased(stale!)).toEqual([
        { group: 'g', permits: 4, retired: true },
      ]);
      expect(leased(waiting!)).toEqual([]);
      expect(await semaphore.usage()).toMatchObject({ leased: 4 });

      // Once the client confirms it drew two, the other two are free again.
      await semaphore.handle({
        type: 'sync',
        v: 1,
        clientId: 'a',
        grants: [],
        leases: [{ leaseId, drawn: 2, released: 0, retired: true }],
      });

      const [, served] = await round(
        leasing('a', []),
        leasing('b', [{ group: 'g', count: 1, oldestAt: 3 }])
      );

      expect(leased(served!)).toEqual([
        { group: 'g', permits: 2, retired: false },
      ]);

      // A lease the holder never knew is answered retired and its live
      // footprint charged against that round's budget.
      const [unknown, charged] = await round(
        leasing('c', [], [{ leaseId: 'forgotten', drawn: 2, released: 0 }]),
        leasing('d', [{ group: 'g', count: 1, oldestAt: 4 }])
      );

      expect(leased(unknown!)).toEqual([
        { group: '', permits: 0, retired: true },
      ]);
      expect(leased(charged!)).toEqual([]);
    });

    it('strict: existing footprint is netted once when issuing new leases', async () => {
      const { round } = fixture({
        limit: 10,
        leases: { provisioning: { mode: 'strict' }, permitsPerLease: 2 },
      });

      const [first] = await round(
        leasing('a', [{ group: 'g', count: 1, oldestAt: 1 }])
      );

      expect(given(first!)).toEqual([{ group: 'g', permits: 1 }]);
      expect(leased(first!)).toEqual([
        { group: 'g', permits: 2, retired: false },
      ]);
      const leaseId = first!.leases![0]!.leaseId;

      // Pool: 10 - 1 grant - 2 footprint = 7 left. A second client's lease
      // must come out of 7, not 7 - 2 again.
      const [, second] = await round(
        leasing('a', [], [{ leaseId, drawn: 0, released: 0 }]),
        leasing('b', [{ group: 'g', count: 5, oldestAt: 2 }])
      );

      expect(given(second!)).toEqual([{ group: 'g', permits: 5 }]);
      expect(leased(second!)).toEqual([
        { group: 'g', permits: 2, retired: false },
      ]);
    });

    it('retires a held lease when its group becomes limited, even in an unrelated round', async () => {
      let capped = false;

      const { round } = fixture({
        limit: 10,
        groupLimit: (group) => (capped && group === 'g' ? 1 : undefined),
        leases: { provisioning: { mode: 'over', extra: 4 } },
      });

      const [first] = await round(
        leasing('a', [{ group: 'g', count: 1, oldestAt: 1 }])
      );

      expect(leased(first!)).toHaveLength(1);

      capped = true;

      const [, holder] = await round(
        leasing('b', [{ group: 'other', count: 1, oldestAt: 2 }]),
        leasing('a', [])
      );

      expect(leased(holder!)).toEqual([
        { group: 'g', permits: 4, retired: true },
      ]);
    });

    it('retires undrawn lease headroom when the limit is lowered, freeing it once the client confirms', async () => {
      let limit = 10;

      const { semaphore, round } = fixture({
        limit: () => limit,
        leases: { provisioning: { mode: 'strict' } },
      });

      const [first] = await round(
        leasing('a', [{ group: 'g', count: 2, oldestAt: 1 }])
      );

      const leaseId = first!.leases![0]!.leaseId;
      expect(leased(first!)).toEqual([
        { group: 'g', permits: 8, retired: false },
      ]);

      limit = 5;

      const [second] = await round(
        leasing('a', [], [{ leaseId, drawn: 3, released: 0 }])
      );

      // 2 granted + 8 leased = 10 > 5: the lease stops drawing, but the client
      // may have drawn since its report, so all 8 stay counted.
      expect(leased(second!)).toEqual([
        { group: 'g', permits: 8, retired: true },
      ]);
      expect(await semaphore.usage()).toMatchObject({ granted: 2, leased: 8 });

      // It had drawn one more by the time it stopped; that is what stays held.
      await semaphore.handle({
        type: 'sync',
        v: 1,
        clientId: 'a',
        grants: [],
        leases: [{ leaseId, drawn: 4, released: 0, retired: true }],
      });
      expect(await semaphore.usage()).toMatchObject({ granted: 2, leased: 4 });
    });

    it('under: a reserve at or above the limit still leaves one permit for grants', async () => {
      let limit = 3;

      const { round } = fixture({
        limit: () => limit,
        groupLimit: (group) => (group === 'capped' ? 1 : undefined),
        leases: { provisioning: { mode: 'under', reserve: 3 } },
      });

      // 'capped' is excluded from leases, so only grants can admit it.
      const [first] = await round(
        leasing('a', [{ group: 'capped', count: 1, oldestAt: 1 }])
      );

      expect(given(first!)).toEqual([{ group: 'capped', permits: 1 }]);

      limit = 1;

      const [second] = await round(
        request('b', [{ group: 'other', count: 1, oldestAt: 2 }])
      );

      expect(given(second!)).toEqual([]);
      expect(second!.blocked).toEqual([{ group: 'other', reason: 'limit' }]);
    });

    it('under: shares the last lease permits with the oldest demand and takes back idle leases', async () => {
      const { semaphore, round } = fixture({
        limit: 4,
        leases: {
          provisioning: { mode: 'under', reserve: 3 },
          permitsPerLease: 3,
        },
      });

      // 'z' takes the one grant permit; the reserve of 3 goes to a lease for 'a'.
      const [, first] = await round(
        request('z', [{ group: 'g', count: 1, oldestAt: 0 }]),
        leasing('a', [{ group: 'g', count: 1, oldestAt: 1 }])
      );

      const leaseId = first!.leases![0]!.leaseId;
      expect(given(first!)).toEqual([]);
      expect(leased(first!)).toEqual([
        { group: 'g', permits: 3, retired: false },
      ]);

      // 'a' drew one and released it: two undrawn permits stay with its lease,
      // one is left for two waiting clients. The oldest gets it.
      const [, b, c] = await round(
        leasing('a', [], [{ leaseId, drawn: 1, released: 1 }]),
        leasing('b', [{ group: 'g', count: 1, oldestAt: 2 }]),
        leasing('c', [{ group: 'g', count: 1, oldestAt: 3 }])
      );

      expect(leased(b!)).toEqual([{ group: 'g', permits: 1, retired: false }]);
      expect(leased(c!)).toEqual([]);
      expect(c!.contended).toBe(true);

      // Told the holder is contended, 'a' returns its idle headroom.
      await expect(
        semaphore.handle({
          type: 'sync',
          v: 1,
          clientId: 'a',
          grants: [],
          leases: [{ leaseId, drawn: 1, released: 1, retired: true }],
        })
      ).resolves.toMatchObject({ contended: true });
      expect(await semaphore.usage()).toMatchObject({ leased: 1 });

      const [later] = await round(
        leasing('c', [{ group: 'g', count: 1, oldestAt: 3 }])
      );

      expect(leased(later!)).toEqual([
        { group: 'g', permits: 2, retired: false },
      ]);
      expect(later!.contended).toBeUndefined();
    });

    it('excludes limited groups unless leasing within the group limit', async () => {
      const excluded = fixture({
        limit: 10,
        groupLimit: (group) => (group === 'capped' ? 3 : undefined),
        leases: { provisioning: { mode: 'over', extra: 10 } },
      });

      const [first] = await excluded.round(
        leasing('a', [{ group: 'capped', count: 5, oldestAt: 1 }])
      );

      expect(given(first!)).toEqual([{ group: 'capped', permits: 3 }]);
      expect(leased(first!)).toEqual([]);

      const within = fixture({
        limit: 10,
        groupLimit: (group) => (group === 'capped' ? 3 : undefined),
        leases: {
          provisioning: { mode: 'over', extra: 10 },
          limitedGroups: 'withinGroupLimit',
        },
      });

      const [second] = await within.round(
        leasing('a', [{ group: 'capped', count: 2, oldestAt: 1 }])
      );

      expect(given(second!)).toEqual([{ group: 'capped', permits: 2 }]);
      expect(leased(second!)).toEqual([
        { group: 'capped', permits: 1, retired: false },
      ]);
    });

    it.each([
      { mode: 'strict' },
      { mode: 'under', reserve: 4 },
      { mode: 'over', extra: 10 },
    ] satisfies SemaphoreProvisioning[])(
      '$mode: grants count lease footprint against the group limit until the lease settles',
      async (provisioning) => {
        const { round } = fixture({
          limit: 10,
          groupLimit: (group) => (group === 'capped' ? 3 : undefined),
          leases: { provisioning, limitedGroups: 'withinGroupLimit' },
        });

        const [first] = await round(
          leasing('a', [{ group: 'capped', count: 2, oldestAt: 1 }])
        );

        expect(given(first!)).toEqual([{ group: 'capped', permits: 2 }]);
        expect(leased(first!)).toEqual([
          { group: 'capped', permits: 1, retired: false },
        ]);
        const leaseId = first!.leases![0]!.leaseId;

        // 2 granted + 1 leased: the group is at its limit of 3.
        const [other] = await round(
          leasing('b', [{ group: 'capped', count: 1, oldestAt: 2 }])
        );

        expect(given(other!)).toEqual([]);
        expect(leased(other!)).toEqual([]);
        expect(other!.blocked).toEqual([
          { group: 'capped', reason: 'group_limit' },
        ]);

        // The lease holder drew its permit and asks for more: still full.
        const [holder] = await round(
          leasing(
            'a',
            [{ group: 'capped', count: 1, oldestAt: 3 }],
            [{ leaseId, drawn: 1, released: 0 }]
          )
        );

        expect(given(holder!)).toEqual([]);
        expect(leased(holder!)).toEqual([
          { group: 'capped', permits: 1, retired: false },
        ]);

        // Releasing the drawn permit settles the lease and frees its room in
        // the same round.
        const [settled, waiting] = await round(
          leasing('a', [], [{ leaseId, drawn: 1, released: 1 }]),
          leasing('b', [{ group: 'capped', count: 1, oldestAt: 2 }])
        );

        expect(leased(settled!)).toEqual([
          { group: 'capped', permits: 1, retired: true },
        ]);
        expect(given(waiting!)).toEqual([{ group: 'capped', permits: 1 }]);
        expect(leased(waiting!)).toEqual([]);
      }
    );

    it('charges a group with the permits of its leases not yet released', async () => {
      const { round } = fixture({
        limit: 10,
        groupLimit: (group) => (group === 'capped' ? 5 : undefined),
        leases: {
          provisioning: { mode: 'over', extra: 10 },
          limitedGroups: 'withinGroupLimit',
        },
      });

      const [first] = await round(
        leasing('a', [{ group: 'capped', count: 2, oldestAt: 1 }])
      );

      expect(given(first!)).toEqual([{ group: 'capped', permits: 2 }]);
      expect(leased(first!)).toEqual([
        { group: 'capped', permits: 3, retired: false },
      ]);
      const leaseId = first!.leases![0]!.leaseId;

      // Drawn permits do not matter, only released ones: 3 - 1 = 2 stay
      // charged, leaving 5 - 2 - 2 = 1.
      const [, second] = await round(
        leasing('a', [], [{ leaseId, drawn: 2, released: 1 }]),
        leasing('b', [{ group: 'capped', count: 3, oldestAt: 2 }])
      );

      expect(given(second!)).toEqual([{ group: 'capped', permits: 1 }]);
      expect(leased(second!)).toEqual([]);

      // Confirming the retirement shrinks the lease to what was drawn: 2 - 1.
      const [, third] = await round(
        leasing('a', [], [{ leaseId, drawn: 2, released: 1, retired: true }]),
        leasing('c', [{ group: 'capped', count: 3, oldestAt: 3 }])
      );

      expect(given(third!)).toEqual([{ group: 'capped', permits: 1 }]);

      const [, fourth] = await round(
        leasing('a', [], [{ leaseId, drawn: 2, released: 2, retired: true }]),
        leasing('d', [{ group: 'capped', count: 3, oldestAt: 4 }])
      );

      expect(given(fourth!)).toEqual([{ group: 'capped', permits: 1 }]);
    });

    it('keeps an expired lease charged to its group until its client confirms', async () => {
      const { semaphore, round } = fixture({
        limit: 10,
        groupLimit: (group) => (group === 'capped' ? 3 : undefined),
        grantTimeoutMs: 60_000,
        leases: {
          provisioning: { mode: 'over', extra: 10 },
          limitedGroups: 'withinGroupLimit',
          ttlMs: 5_000,
        },
      });

      const [first] = await round(
        leasing('a', [{ group: 'capped', count: 2, oldestAt: 1 }])
      );

      const leaseId = first!.leases![0]!.leaseId;

      vi.setSystemTime(Date.now() + 6_000);

      const [expired] = await round(
        leasing('b', [{ group: 'capped', count: 1, oldestAt: 2 }])
      );

      expect(given(expired!)).toEqual([]);
      expect(expired!.blocked).toEqual([
        { group: 'capped', reason: 'group_limit' },
      ]);

      await semaphore.handle({
        type: 'sync',
        v: 1,
        clientId: 'a',
        grants: [],
        leases: [{ leaseId, drawn: 0, released: 0, retired: true }],
      });

      const [confirmed] = await round(
        leasing('b', [{ group: 'capped', count: 1, oldestAt: 2 }])
      );

      expect(given(confirmed!)).toEqual([{ group: 'capped', permits: 1 }]);
    });

    it('exclude: a retired lease of a newly limited group counts against its limit until confirmed', async () => {
      let capped = false;

      const { semaphore, round } = fixture({
        limit: 10,
        groupLimit: (group) => (capped && group === 'g' ? 3 : undefined),
        grantTimeoutMs: 60_000,
        leases: { provisioning: { mode: 'over', extra: 4 } },
      });

      const [first] = await round(
        leasing('a', [{ group: 'g', count: 1, oldestAt: 1 }])
      );

      expect(given(first!)).toEqual([{ group: 'g', permits: 1 }]);
      expect(leased(first!)).toEqual([
        { group: 'g', permits: 4, retired: false },
      ]);
      const leaseId = first!.leases![0]!.leaseId;

      capped = true;

      const [second] = await round(
        leasing('b', [{ group: 'g', count: 1, oldestAt: 2 }])
      );

      expect(given(second!)).toEqual([]);
      expect(second!.blocked).toEqual([{ group: 'g', reason: 'group_limit' }]);

      // The client drew one before it stopped: 1 granted + 1 leased of 3.
      await semaphore.handle({
        type: 'sync',
        v: 1,
        clientId: 'a',
        grants: [],
        leases: [{ leaseId, drawn: 1, released: 0, retired: true }],
      });

      const [third] = await round(
        leasing('b', [{ group: 'g', count: 2, oldestAt: 2 }])
      );

      expect(given(third!)).toEqual([{ group: 'g', permits: 1 }]);
      expect(leased(third!)).toEqual([]);
    });

    it('issues a new lease within the group limit without charging an existing lease twice', async () => {
      const { round } = fixture({
        limit: 3,
        groupLimit: (group) => (group === 'capped' ? 4 : undefined),
        grantTimeoutMs: 60_000,
        leases: {
          provisioning: { mode: 'over', extra: 10 },
          limitedGroups: 'withinGroupLimit',
        },
      });

      const [first] = await round(
        leasing('a', [{ group: 'capped', count: 2, oldestAt: 1 }])
      );

      expect(given(first!)).toEqual([{ group: 'capped', permits: 2 }]);
      expect(leased(first!)).toEqual([
        { group: 'capped', permits: 2, retired: false },
      ]);
      const leaseId = first!.leases![0]!.leaseId;

      // 'z' takes the last permit of the limit, so only a lease can serve
      // 'a'. The group holds 2 granted + 1 leased of 4: one permit is left.
      const [, second] = await round(
        request('z', [{ group: 'other', count: 1, oldestAt: 0 }]),
        leasing(
          'a',
          [{ group: 'capped', count: 1, oldestAt: 2 }],
          [{ leaseId, drawn: 2, released: 1 }]
        )
      );

      expect(given(second!)).toEqual([]);
      expect(leased(second!)).toEqual([
        { group: 'capped', permits: 2, retired: false },
        { group: 'capped', permits: 1, retired: false },
      ]);
    });

    it('keeps a grant and a lease issued to one group in the same round within its limit', async () => {
      const { round } = fixture({
        limit: 10,
        groupLimit: (group) => (group === 'capped' ? 3 : undefined),
        leases: {
          provisioning: { mode: 'over', extra: 10 },
          limitedGroups: 'withinGroupLimit',
        },
      });

      const [a, b] = await round(
        leasing('a', [{ group: 'capped', count: 1, oldestAt: 1 }]),
        leasing('b', [{ group: 'capped', count: 1, oldestAt: 2 }])
      );

      expect(given(a!)).toEqual([{ group: 'capped', permits: 1 }]);
      expect(given(b!)).toEqual([{ group: 'capped', permits: 1 }]);
      expect(leased(a!)).toEqual([
        { group: 'capped', permits: 1, retired: false },
      ]);
      expect(leased(b!)).toEqual([]);

      const [c] = await round(
        leasing('c', [{ group: 'capped', count: 1, oldestAt: 3 }])
      );

      expect(given(c!)).toEqual([]);
      expect(leased(c!)).toEqual([]);
    });

    it('retires and settles outstanding leases after leasing is disabled', async () => {
      const storage = new FakeStorage();

      const withLeases = new DurabilitySemaphoreServer({
        context: contextFor(storage),
        limit: 4,
        grantTimeoutMs: 60_000,
        leases: {
          provisioning: { mode: 'strict' },
          permitsPerLease: 3,
        },
      });

      const pendingFirst = withLeases.handle(
        leasing('a', [{ group: 'g', count: 1, oldestAt: 1 }])
      );

      await vi.advanceTimersByTimeAsync(1_000);
      const first = v.parse(permitGrantSchema, await pendingFirst);
      expect(leased(first)).toEqual([
        { group: 'g', permits: 3, retired: false },
      ]);

      const issuedLease = first.leases?.[0];

      if (issuedLease === undefined) {
        throw new Error('Expected an issued lease');
      }

      const leaseId = issuedLease.leaseId;

      const withoutLeases = new DurabilitySemaphoreServer({
        context: contextFor(storage),
        limit: 4,
        grantTimeoutMs: 60_000,
      });

      expect(await withoutLeases.usage()).toMatchObject({
        limit: 4,
        granted: 1,
        leased: 3,
        available: 0,
      });

      const synced = v.parse(
        permitSyncResultSchema,
        await withoutLeases.handle({
          type: 'sync',
          v: 1,
          clientId: 'a',
          grants: [],
          leases: [{ leaseId, drawn: 2, released: 1 }],
        })
      );

      expect(leased(synced)).toEqual([
        { group: 'g', permits: 3, retired: true },
      ]);

      const pendingSettled = withoutLeases.handle(
        leasing(
          'a',
          [{ group: 'g', count: 2, oldestAt: 2 }],
          [{ leaseId, drawn: 2, released: 2, retired: true }]
        )
      );

      await vi.advanceTimersByTimeAsync(2_000);
      const settled = v.parse(permitGrantSchema, await pendingSettled);
      expect(given(settled)).toEqual([{ group: 'g', permits: 2 }]);
      expect(leased(settled)).toEqual([
        { group: 'g', permits: 2, retired: true },
      ]);
      expect(await withoutLeases.usage()).toMatchObject({
        limit: 4,
        granted: 3,
        leased: 0,
        available: 1,
      });
    });
  });

  it('drives the holder through SemaphoreClient', async () => {
    const { semaphore } = fixture();
    const invoked: string[] = [];

    const client = new SemaphoreClient({
      invoke: (address, message) => {
        invoked.push(`${address.key}:${address.locationHint}`);

        return semaphore.handle(message);
      },
      locationHint: () => 'weur',
    });

    const reply = client.request(
      'acct',
      request('c', [{ group: 'g', count: 1, oldestAt: 1 }])
    );

    await vi.advanceTimersByTimeAsync(1_000);
    const grant = await reply;
    expect(client.nextRequestAt('acct')).toBe(grant.nextRequestAt);
    expect(invoked).toEqual(['acct:weur']);
    await expect(
      client.sync('acct', { type: 'sync', v: 1, clientId: 'c', grants: [] })
    ).resolves.toMatchObject({ type: 'synced' });

    const broken = new SemaphoreClient({
      invoke: async () => ({ type: 'synced', v: 1, grantResults: [] }),
    });

    await expect(broken.request('acct', request('c', []))).rejects.toThrow(
      /Unexpected response/
    );
    await expect(
      broken.sync('', { type: 'sync', v: 1, clientId: 'c', grants: [] })
    ).rejects.toThrow(/non-empty/);
  });

  it('preserves the config object as receiver for SemaphoreClient callbacks', async () => {
    const { semaphore } = fixture();
    const seen: string[] = [];

    const config: SemaphoreClientConfig & {
      region: DurableObjectLocationHint;
      seen: string[];
    } = {
      region: 'weur',
      seen,
      locationHint() {
        return this.region;
      },
      invoke(address, message) {
        this.seen.push(`${address.key}:${address.locationHint}`);

        return semaphore.handle(message);
      },
    };

    const client = new SemaphoreClient(config);

    const reply = client.request(
      'acct',
      request('c', [{ group: 'g', count: 1, oldestAt: 1 }])
    );

    await vi.advanceTimersByTimeAsync(1_000);
    await reply;
    await client.sync('acct', {
      type: 'sync',
      v: 1,
      clientId: 'c',
      grants: [],
    });

    expect(config.seen).toEqual(['acct:weur', 'acct:weur']);
  });
});

describe('semaphore schema upgrades', () => {
  it('adds lease tables on top of an earlier semaphore schema', async () => {
    const { DurabilitySemaphoreServer: Server } = await import('./server');

    const {
      durabilitySemaphoreMigrations,
      durabilitySemaphoreQueueMigrations,
    } = await import('./migrations');

    const { migrateCapability } = await import('../shared/migrations');
    const storage = new FakeStorage();
    migrateCapability(
      storage,
      'semaphore',
      durabilitySemaphoreMigrations,
      'durability_0007_create_semaphore'
    );
    migrateCapability(
      storage,
      'semaphoreQueue',
      durabilitySemaphoreQueueMigrations,
      'durability_0008_create_semaphore_queue'
    );

    expect(Server.migrate({ storage })).toMatchObject({
      applied: [
        'durability_0009_create_semaphore_leases',
        'durability_0020_semaphore_channels',
      ],
    });
    expect(
      migrateCapability(
        storage,
        'semaphoreQueue',
        durabilitySemaphoreQueueMigrations,
        undefined
      )
    ).toMatchObject({
      applied: [
        'durability_0010_add_semaphore_queue_leases',
        'durability_0011_renew_semaphore_queue_leases',
        'durability_0021_semaphore_queue_channels',
        'durability_0037_semaphore_queue_request_page',
      ],
    });
    expect(
      storage.sql
        .exec(
          "SELECT name FROM pragma_table_info('durability_semaphore_queue_items')"
        )
        .toArray()
        .map((row) => row['name'])
    ).toContain('lease_id');
  });
});
