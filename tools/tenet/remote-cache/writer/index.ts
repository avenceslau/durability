import { Hono } from 'hono';
import { authenticate, type TenetCache } from '../auth.ts';
import { envelopeBytes, readBody } from '../protocol.ts';
import { lifetimeMs, objectKey } from '../storage.ts';

const app = new Hono<TenetCache>();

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

  const key = objectKey(context.env.CACHE_NAMESPACE, context.req.param('key'));

  // If-Unmodified-Since admits missing or expired objects atomically.
  // Losing a race to another publisher is an idempotent success.
  await context.env.RESULTS.put(key, bytes, {
    onlyIf: { uploadedBefore: new Date(Date.now() - lifetimeMs) },
  });

  return context.body(null, 204);
});

export default app;
