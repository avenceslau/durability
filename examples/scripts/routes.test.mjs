import assert from 'node:assert/strict';
import test from 'node:test';

import accountConcurrency, {
  AccountLimit,
  JobShard,
  limits,
} from '../account-concurrency/worker.ts';
import emailQueue, {
  EmailConsumer,
  EmailDelivery,
  redrive,
  routing,
} from '../email-queue/worker.ts';
import eventTopics, { Partition } from '../event-topics/worker.ts';
import gettingStarted, { Jobs } from '../getting-started/worker.ts';
import imageJobs, { ImageJobs } from '../image-jobs/worker.ts';
import jobDashboard, { Dashboard, Pipeline } from '../job-dashboard/worker.ts';
import realtimeTodos, { TodoList } from '../realtime-todos/worker.ts';
import rpcTransforms, { Counter } from '../rpc-transforms/worker.ts';
import subscriptionRenewals, {
  Subscription,
} from '../subscription-renewals/worker.ts';

test('getting-started routes POST, GET, 400, 405, 409, and 404', async () => {
  assert.equal(Jobs.name, 'Jobs');

  const submitted = [];

  const env = {
    JOBS: {
      getByName(name) {
        return {
          async submit(id, text) {
            if (id === 'dup') {
              const error = new Error('Payload mismatch');
              error.name = 'DuplicateDurablePayloadError';
              throw error;
            }

            submitted.push({ name, id, text });
          },
          async result(id) {
            return { status: 'completed', id, result: { words: 3 } };
          },
        };
      },
    },
  };

  const accepted = await gettingStarted.fetch(
    new Request('https://example.test/jobs/job-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'one two three' }),
    }),
    env
  );

  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), { id: 'job-1' });
  assert.deepEqual(submitted, [
    { name: 'demo', id: 'job-1', text: 'one two three' },
  ]);

  const badJson = await gettingStarted.fetch(
    new Request('https://example.test/jobs/job-1', {
      method: 'POST',
      body: '{invalid',
    }),
    env
  );

  assert.equal(badJson.status, 400);
  assert.equal(await badJson.text(), 'Expected JSON');

  const badBody = await gettingStarted.fetch(
    new Request('https://example.test/jobs/job-1', {
      method: 'POST',
      body: JSON.stringify({ count: 1 }),
    }),
    env
  );

  assert.equal(badBody.status, 400);
  assert.equal(await badBody.text(), 'Expected { "text": string }');

  const conflict = await gettingStarted.fetch(
    new Request('https://example.test/jobs/dup', {
      method: 'POST',
      body: JSON.stringify({ text: 'different' }),
    }),
    env
  );

  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: 'Payload mismatch' });

  const lookup = await gettingStarted.fetch(
    new Request('https://example.test/jobs/job-1'),
    env
  );

  assert.equal(lookup.status, 200);
  assert.deepEqual(await lookup.json(), {
    status: 'completed',
    id: 'job-1',
    result: { words: 3 },
  });

  const methodNotAllowed = await gettingStarted.fetch(
    new Request('https://example.test/jobs/job-1', { method: 'DELETE' }),
    env
  );

  assert.equal(methodNotAllowed.status, 405);
  assert.equal(methodNotAllowed.headers.get('Allow'), 'GET, POST');
  assert.equal(await methodNotAllowed.text(), 'Method not allowed');

  const missing = await gettingStarted.fetch(
    new Request('https://example.test/unknown'),
    env
  );

  assert.equal(missing.status, 404);
  assert.equal(await missing.text(), 'Use POST or GET /jobs/:id');
});

test('image-jobs routes resize, result, width query, and 404 fallback', async () => {
  assert.equal(ImageJobs.name, 'ImageJobs');

  const calls = [];

  const env = {
    IMAGE_JOBS: {
      getByName(name) {
        return {
          async resize(imageId, width) {
            calls.push({ op: 'resize', name, imageId, width });
          },
          async result(imageId, width) {
            calls.push({ op: 'result', name, imageId, width });

            return {
              status: 'completed',
              result: { url: `/${imageId}/${width}` },
            };
          },
        };
      },
    },
  };

  const resized = await imageJobs.fetch(
    new Request('https://example.test/hero/resize?width=800', {
      method: 'POST',
    }),
    env
  );

  assert.equal(resized.status, 202);
  assert.equal(await resized.text(), 'registered');

  const result = await imageJobs.fetch(
    new Request('https://example.test/hero/result'),
    env
  );

  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), {
    status: 'completed',
    result: { url: '/hero/512' },
  });

  assert.deepEqual(calls, [
    { op: 'resize', name: 'hero', imageId: 'hero', width: 800 },
    { op: 'result', name: 'hero', imageId: 'hero', width: 512 },
  ]);

  const notFound = await imageJobs.fetch(
    new Request('https://example.test/hero/other'),
    env
  );

  assert.equal(notFound.status, 404);
  assert.equal(
    await notFound.text(),
    'Expected /:imageId/resize or /:imageId/result'
  );
});

test('subscription-renewals routes subscribe, cancel, and 404 fallback', async () => {
  assert.equal(Subscription.name, 'Subscription');

  const actions = [];

  const env = {
    SUBSCRIPTIONS: {
      getByName(name) {
        return {
          async subscribe(customerId) {
            actions.push({ op: 'subscribe', name, customerId });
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
    { op: 'subscribe', name: 'cust-9', customerId: 'cust-9' },
    { op: 'cancel', name: 'cust-9' },
  ]);
});

test('email-queue enforces POST and preserves named exports', async () => {
  assert.equal(EmailConsumer.name, 'EmailConsumer');
  assert.equal(EmailDelivery.name, 'EmailDelivery');
  assert.equal(redrive.name, 'redrive');
  assert.ok(routing.push);

  const rejected = await emailQueue.fetch(
    new Request('https://example.test/', { method: 'GET' }),
    {}
  );

  assert.equal(rejected.status, 405);
  assert.equal(await rejected.text(), 'POST an email array');
});

test('event-topics routes GET polling and 405 fallback', async () => {
  assert.equal(Partition.name, 'Partition');

  const polled = [];
  const committed = [];

  const env = {
    PARTITIONS: {
      getByName(name) {
        return {
          async consume(group, limit) {
            polled.push({ name, group, limit });

            if (name.endsWith(':0')) {
              return {
                records: [
                  {
                    offset: 1,
                    body: { topic: 'orders', partitionKey: 'a', payload: 'p' },
                  },
                ],
                nextOffset: 2,
                lag: 0,
              };
            }

            return { records: [], nextOffset: 0, lag: 0 };
          },
          async commit(group, offset) {
            committed.push({ name, group, offset });
          },
        };
      },
    },
  };

  const response = await eventTopics.fetch(
    new Request('https://example.test/?topic=orders&group=billing'),
    env
  );

  assert.equal(response.status, 200);

  const pages = await response.json();
  assert.equal(pages.length, 8);
  assert.deepEqual(pages[0], { nextOffset: 2, lag: 0, handled: 1 });
  assert.equal(polled.length, 8);
  assert.deepEqual(committed, [
    { name: 'orders:0', group: 'billing', offset: 2 },
  ]);

  const methodNotAllowed = await eventTopics.fetch(
    new Request('https://example.test/', { method: 'DELETE' }),
    env
  );

  assert.equal(methodNotAllowed.status, 405);
  assert.equal(await methodNotAllowed.text(), 'POST events or GET ?group=');
});

test('rpc-transforms forwards x-request-id and invokes the Counter stub', async () => {
  assert.equal(Counter.name, 'Counter');

  const seenContexts = [];

  const env = {
    COUNTERS: {
      getByName(name) {
        return {
          setContext(context) {
            seenContexts.push({ name, context });

            return {
              async invoke(method, args) {
                assert.equal(method, 'increment');

                return 41 + args[0];
              },
            };
          },
          async increment(delta) {
            return delta;
          },
        };
      },
    },
  };

  const response = await rpcTransforms.fetch(
    new Request('https://example.test/anything', {
      headers: { 'x-request-id': 'req-42' },
    }),
    env
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { requestId: 'req-42', value: 42 });
  assert.deepEqual(seenContexts, [
    { name: 'global', context: { requestId: 'req-42' } },
  ]);

  const generated = await rpcTransforms.fetch(
    new Request('https://example.test/anything'),
    env
  );

  assert.equal(generated.status, 200);

  const generatedBody = await generated.json();
  assert.match(generatedBody.requestId, /^[\da-f-]{36}$/iu);
  assert.equal(generatedBody.value, 42);
});

test('realtime-todos authenticates and forwards WebSocket upgrades with x-user-id', async () => {
  assert.equal(TodoList.name, 'TodoList');

  const forwarded = [];

  const env = {
    TODO_LISTS: {
      getByName(name) {
        return {
          async fetch(request) {
            forwarded.push({
              name,
              url: request.url,
              userId: request.headers.get('x-user-id'),
              upgrade: request.headers.get('upgrade'),
            });

            return new Response('upgraded', { status: 200 });
          },
        };
      },
    },
  };

  const previousAuthenticate = globalThis.authenticate;

  try {
    globalThis.authenticate = async () => undefined;

    const unauthorized = await realtimeTodos.fetch(
      new Request('https://example.test/lists/work/ws'),
      env
    );

    assert.equal(unauthorized.status, 401);
    assert.equal(await unauthorized.text(), 'Unauthorized');

    globalThis.authenticate = async () => 'user-7';

    const ok = await realtimeTodos.fetch(
      new Request('https://example.test/lists/work/ws', {
        headers: { Upgrade: 'websocket' },
      }),
      env
    );

    assert.equal(ok.status, 200);
    assert.deepEqual(forwarded, [
      {
        name: 'work',
        url: 'https://example.test/lists/work/ws',
        userId: 'user-7',
        upgrade: 'websocket',
      },
    ]);

    const missing = await realtimeTodos.fetch(
      new Request('https://example.test/lists/work/other'),
      env
    );

    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), 'Not found');
  } finally {
    if (previousAuthenticate === undefined) {
      delete globalThis.authenticate;
    } else {
      globalThis.authenticate = previousAuthenticate;
    }
  }
});

test('job-dashboard routes WebSocket upgrades, POST imports, validation, and 404', async () => {
  assert.equal(Dashboard.name, 'Dashboard');
  assert.equal(Pipeline.name, 'Pipeline');

  const dashboardCalls = [];
  const pipelineCalls = [];

  const env = {
    DASHBOARD: {
      getByName(tenant) {
        return {
          async fetch(request) {
            dashboardCalls.push({ tenant, url: request.url });

            return new Response('ws-ok');
          },
        };
      },
    },
    PIPELINE: {
      getByName(tenant) {
        return {
          async importOrder(orderId) {
            pipelineCalls.push({ tenant, orderId });
          },
          track(orderId) {
            return {
              async wait() {
                return orderId === 'slow'
                  ? { status: 'pending' }
                  : { status: 'completed', orderId };
              },
            };
          },
        };
      },
    },
  };

  const websocketResponse = await jobDashboard.fetch(
    new Request('https://example.test/tenants/acme/ws'),
    env
  );

  assert.equal(websocketResponse.status, 200);
  assert.deepEqual(dashboardCalls, [
    { tenant: 'acme', url: 'https://example.test/tenants/acme/ws' },
  ]);

  const completed = await jobDashboard.fetch(
    new Request('https://example.test/tenants/acme/imports?order=ord-1', {
      method: 'POST',
    }),
    env
  );

  assert.equal(completed.status, 200);
  assert.deepEqual(await completed.json(), {
    status: 'completed',
    orderId: 'ord-1',
  });

  const pending = await jobDashboard.fetch(
    new Request('https://example.test/tenants/acme/imports?order=slow', {
      method: 'POST',
    }),
    env
  );

  assert.equal(pending.status, 202);
  assert.deepEqual(await pending.json(), { status: 'pending' });

  const missingOrder = await jobDashboard.fetch(
    new Request('https://example.test/tenants/acme/imports', {
      method: 'POST',
    }),
    env
  );

  assert.equal(missingOrder.status, 400);
  assert.equal(await missingOrder.text(), 'Expected POST ?order=<id>');

  const wrongMethod = await jobDashboard.fetch(
    new Request('https://example.test/tenants/acme/imports?order=ord-1'),
    env
  );

  assert.equal(wrongMethod.status, 400);
  assert.equal(await wrongMethod.text(), 'Expected POST ?order=<id>');

  const notFound = await jobDashboard.fetch(
    new Request('https://example.test/tenants/acme/unknown'),
    env
  );

  assert.equal(notFound.status, 404);
  assert.equal(await notFound.text(), 'Not found');

  assert.deepEqual(pipelineCalls, [
    { tenant: 'acme', orderId: 'ord-1' },
    { tenant: 'acme', orderId: 'slow' },
  ]);
});

test('account-concurrency routes POST batches to shards and rejects non-POST', async () => {
  assert.equal(AccountLimit.name, 'AccountLimit');
  assert.equal(JobShard.name, 'JobShard');
  assert.ok(limits.with);

  const submitted = [];

  const env = {
    JOB_SHARDS: {
      getByName(shard) {
        return {
          async submit(jobs) {
            submitted.push({ shard, ids: jobs.map((job) => job.id) });

            return { queued: jobs.map((job) => job.id) };
          },
        };
      },
    },
  };

  const accepted = await accountConcurrency.fetch(
    new Request('https://example.test/', {
      method: 'POST',
      body: JSON.stringify([
        { id: 'j1', accountId: 'acct-1', workflowId: 'wf-1', payload: {} },
        { id: 'j2', accountId: 'acct-1', workflowId: 'wf-2', payload: {} },
      ]),
    }),
    env
  );

  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), [{ queued: ['j1', 'j2'] }]);
  assert.equal(submitted.length, 1);
  assert.deepEqual(submitted[0]?.ids, ['j1', 'j2']);

  const rejected = await accountConcurrency.fetch(
    new Request('https://example.test/', { method: 'GET' }),
    env
  );

  assert.equal(rejected.status, 405);
  assert.equal(await rejected.text(), 'POST a job array');
});
