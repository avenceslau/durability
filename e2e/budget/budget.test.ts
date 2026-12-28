import assert from 'node:assert/strict';
import test from 'node:test';
import { checkBudget } from './budget.ts';

const account = 'a'.repeat(32);
const limits = { workersCents: 500, durableObjectsCents: 100 };

const workers = {
  account_id: 123,
  product_id: 'workers',
  enabled: true,
  action: 'usage_block',
  threshold_cents: 500,
};

const objects = {
  ...workers,
  product_id: 'durable_objects',
  threshold_cents: 99,
};

test('unset or invalid limits never read billing', async () => {
  let calls = 0;

  const request = async () => {
    calls++;
    throw new Error('unexpected lookup');
  };

  await checkBudget({}, account, 'test', request);

  const invalid = [0, -1, 0.1, NaN, Infinity, 2 ** 53];

  await Promise.all(
    invalid.map((workersCents) =>
      assert.rejects(checkBudget({ workersCents }, account, 'test', request))
    )
  );

  assert.equal(calls, 0);
});

test('one read for the deployment account verifies both blocks', async () => {
  let reads = 0;

  await checkBudget(limits, account, 'test', async (url, options) => {
    reads++;

    assert.equal(
      url,
      `https://api.cloudflare.com/client/v4/accounts/${account}/billing/spend-policies`
    );
    assert.equal(options?.method ?? 'GET', 'GET');
    assert.equal(options?.redirect, 'error');
    assert.deepEqual(options?.headers, { Authorization: 'Bearer test' });

    return Response.json({
      success: true,
      errors: [],
      result: [workers, objects],
    });
  });

  assert.equal(reads, 1);
});

test('only configured products need a matching block', async () => {
  let reads = 0;

  const request = async () => {
    reads++;

    return Response.json({
      success: true,
      errors: [],
      result: [objects],
    });
  };

  await checkBudget({ durableObjectsCents: 99 }, account, 'test', request);
  assert.equal(reads, 1);

  await assert.rejects(
    checkBudget({ durableObjectsCents: 98 }, account, 'test', request),
    /No verified durable_objects limit/
  );
});

const rejected = {
  empty: [],
  missingObjects: [workers],
  missingWorkers: [objects],
  duplicate: [workers, objects, objects],
  mixedAccounts: [workers, { ...objects, account_id: 456 }],
  alert: [workers, { ...objects, action: 'notification' }],
  disabled: [workers, { ...objects, enabled: false }],
  excessive: [workers, { ...objects, threshold_cents: 101 }],
  malformed: [workers, { ...objects, threshold_cents: '50' }],
  zero: [workers, { ...objects, threshold_cents: 0 }],
};

for (const [reason, result] of Object.entries(rejected)) {
  test(`reject policies: ${reason}`, async () => {
    await assert.rejects(
      checkBudget(limits, account, 'test', async () =>
        Response.json({
          success: true,
          errors: [],
          result,
        })
      )
    );
  });
}

test('fails closed on unavailable or invalid API responses', async () => {
  const policies = {
    success: true,
    errors: [],
    result: [workers, objects],
  };

  const responses = [
    Response.json(policies, { status: 403 }),
    Response.json({ ...policies, success: false }),
    Response.json({ ...policies, errors: ['unverified'] }),
    new Response('invalid'),
  ];

  await Promise.all(
    responses.map((response) =>
      assert.rejects(checkBudget(limits, account, 'test', async () => response))
    )
  );
});
