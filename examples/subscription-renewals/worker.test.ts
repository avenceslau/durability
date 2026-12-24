import assert from 'node:assert/strict';
import test from 'node:test';

import subscriptionRenewals, { Subscription } from './worker.ts';

test('subscription-renewals routes subscribe, cancel, and 404 fallback', async () => {
  assert.equal(Subscription.name, 'Subscription');

  const actions: {
    op: 'subscribe' | 'cancel';
    name: string;
    customerId?: string;
  }[] = [];

  const env = {
    SUBSCRIPTIONS: {
      getByName(name: string) {
        return {
          async subscribe(customerId: string) {
            actions.push({
              op: 'subscribe',
              name,
              customerId,
            });
          },
          async cancel() {
            actions.push({ op: 'cancel', name });
          },
        };
      },
    },
  };

  const subscribed = await subscriptionRenewals.fetch(
    new Request('https://example.test/cust-9/subscribe', { method: 'POST' }),
    env
  );

  assert.equal(subscribed.status, 201);
  assert.equal(await subscribed.text(), 'subscribed');

  const cancelled = await subscriptionRenewals.fetch(
    new Request('https://example.test/cust-9/cancel', { method: 'POST' }),
    env
  );

  assert.equal(cancelled.status, 200);
  assert.equal(await cancelled.text(), 'cancelled');

  const getFallback = await subscriptionRenewals.fetch(
    new Request('https://example.test/cust-9/subscribe'),
    env
  );

  assert.equal(getFallback.status, 404);
  assert.equal(
    await getFallback.text(),
    'Expected POST /:customerId/(subscribe|cancel)'
  );

  assert.deepEqual(actions, [
    {
      op: 'subscribe',
      name: 'cust-9',
      customerId: 'cust-9',
    },
    { op: 'cancel', name: 'cust-9' },
  ]);
});
