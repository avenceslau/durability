/**
 * Front Worker for the `job-dashboard` example. Browsers upgrade to the
 * tenant's `Dashboard`. A plain HTTP import talks to the `Pipeline` directly:
 * register, then wait on the handle in the same pipelined round trip.
 */
import { Hono } from 'hono';
import type { Env } from './shared';

export { Dashboard } from './dashboard';

export { Pipeline } from './pipeline';

const app = new Hono<{ Bindings: Env }>();

app.get('/tenants/:tenant/ws', (c) =>
  c.env.DASHBOARD.getByName(c.req.param('tenant')).fetch(c.req.raw)
);

app.post('/tenants/:tenant/imports', async (c) => {
  const orderId = c.req.query('order');

  if (!orderId) {
    return c.text('Expected POST ?order=<id>', 400);
  }

  const pipeline = c.env.PIPELINE.getByName(c.req.param('tenant'));
  await pipeline.importOrder(orderId);
  const outcome = await pipeline.track(orderId).wait({ timeoutMs: 10_000 });

  return c.json(outcome, outcome.status === 'pending' ? 202 : 200);
});

app.all('/tenants/:tenant/imports', (c) =>
  c.text('Expected POST ?order=<id>', 400)
);

app.notFound((c) => c.text('Not found', 404));

export default app;
