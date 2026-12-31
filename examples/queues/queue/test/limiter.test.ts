import { expect, it } from 'vitest';
import { limiters } from '../src/namespaces';

const shares = (version: number, permits: number) => ({
  group: 'queue',
  channel: 'shares',
  version,
  topologyVersion: version,
  value: { revision: version, limiters: { owner: { permits, targets: {} } } },
});

const request = (clientId: string, oldestAt: number) => ({
  type: 'request' as const,
  v: 1 as const,
  clientId,
  demand: [{ group: 'orders', count: 1, oldestAt }],
  grants: [],
});

async function saturated() {
  const limiter = limiters().getByName(crypto.randomUUID());
  await limiter.applyShares('owner', shares(1, 1));
  const reply = await limiter.permits(request('busy', 1));

  if (reply.type !== 'grant' || !reply.grants[0]) {
    throw new Error('Expected the only permit');
  }

  const grantId = reply.grants[0].grantId;
  const waiting = limiter.permits(request('older', 2));
  await expect.poll(async () => (await limiter.sample('owner')).blocked).toBe(1);

  return { limiter, grantId, waiting };
}

it('admits a parked waiter when a sync gives back the permit', async () => {
  const { limiter, grantId, waiting } = await saturated();
  await limiter.permits({
    type: 'sync',
    v: 1,
    clientId: 'busy',
    grants: [{ grantId, claimed: 1, released: 1 }],
  });
  expect(await waiting).toMatchObject({ grants: [{ permits: 1 }] });
  expect((await limiter.sample('owner')).granted).toBe(1);
});

it('keeps the losing waiter in the same RPC until the next handoff', async () => {
  const { limiter, grantId, waiting } = await saturated();
  const later = limiter.permits(request('later', 3));
  await expect.poll(async () => (await limiter.sample('owner')).blocked).toBe(2);

  await limiter.permits({
    type: 'sync',
    v: 1,
    clientId: 'busy',
    grants: [{ grantId, claimed: 1, released: 1 }],
  });

  const first = await waiting;

  if (first.type !== 'grant' || !first.grants[0]) {
    throw new Error('The oldest waiter did not get the permit');
  }

  await limiter.permits({
    type: 'sync',
    v: 1,
    clientId: 'older',
    grants: [{ grantId: first.grants[0].grantId, claimed: 1, released: 1 }],
  });

  expect(await later).toMatchObject({ grants: [{ permits: 1 }] });
  expect((await limiter.sample('owner')).granted).toBe(1);
});

it('lets earlier demand compete with a combined return and request', async () => {
  const { limiter, grantId, waiting } = await saturated();

  const later = await limiter.permits({
    ...request('busy', 3),
    grants: [{ grantId, claimed: 1, released: 1 }],
  });

  expect(later).toMatchObject({ grants: [] });
  expect(await waiting).toMatchObject({ grants: [{ permits: 1 }] });
});

it('wakes on a larger share without requiring a release', async () => {
  const { limiter, waiting } = await saturated();
  await limiter.applyShares('owner', shares(2, 2));
  expect(await waiting).toMatchObject({ grants: [{ permits: 1 }] });
  expect((await limiter.sample('owner')).granted).toBe(2);
});

it('bounds a blocked RPC without granting an extra permit', async () => {
  const { waiting, limiter } = await saturated();
  expect(await waiting).toMatchObject({ grants: [] });
  expect((await limiter.sample('owner')).granted).toBe(1);
});
