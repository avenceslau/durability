import { Hono } from 'hono';
import { authenticate, type Cache } from '../auth.ts';
import { maxBytes } from '../protocol.ts';

const app = new Hono<Cache>();

app.onError((_, context) => context.body(null, 503));

app.use('*', authenticate);

app.get('/v1/results/:key{[0-9a-f]{64}}', async (context) => {
  const bytes = await context.env.RESULTS.get(
    context.req.param('key'),
    'arrayBuffer'
  );

  if (!bytes || bytes.byteLength > maxBytes) {
    return context.body(null, 404);
  }

  return context.body(bytes, 200, {
    'Content-Type': 'application/octet-stream',
  });
});

export default app;
