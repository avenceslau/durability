import assert from 'node:assert/strict';
import test from 'node:test';

import jobDashboard, { Dashboard, Pipeline } from './worker.ts';

test('job-dashboard routes WebSocket upgrades, POST imports, validation, and 404', async () => {
  assert.equal(Dashboard.name, 'Dashboard');
  assert.equal(Pipeline.name, 'Pipeline');

  const dashboardCalls: { tenant: string; url: string }[] = [];
  const pipelineCalls: { tenant: string; orderId: string }[] = [];

  const env = {
    DASHBOARD: {
      getByName(tenant: string) {
        return {
          async fetch(request: Request) {
            dashboardCalls.push({ tenant, url: request.url });

            return new Response('ws-ok');
          },
        };
      },
    },
    PIPELINE: {
      getByName(tenant: string) {
        return {
          async importOrder(orderId: string) {
            pipelineCalls.push({ tenant, orderId });
          },
          track(orderId: string) {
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
