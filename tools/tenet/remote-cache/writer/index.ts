import { Hono } from 'hono';
import { authenticate, type Cache } from '../auth.ts';
import { envelopeBytes, readBody } from '../protocol.ts';

const app = new Hono<Cache>();
const retentionSeconds = 24 * 60 * 60;

app.onError((_, context) => context.body(null, 503));

app.use('*', authenticate);

app.put('/v1/publish/:key{[0-9a-f]{64}}', async (context) => {
  const bytes = await readBody(context.req.raw);

  if (!bytes) {
    return context.body(null, 413);
  }

  if (bytes.length <= envelopeBytes) {
    return context.body(null, 400);
  }

  await context.env.RESULTS.put(context.req.param('key'), bytes, {
    expirationTtl: retentionSeconds,
  });

  return context.body(null, 204);
});

export default app;
