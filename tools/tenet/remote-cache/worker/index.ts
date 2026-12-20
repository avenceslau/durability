import { Hono } from 'hono';
import { authenticate, type TenetCache } from './auth.ts';
import { envelopeBytes, maxBytes, readBody } from '../protocol.ts';
import { lifetimeMs, objectKey } from './storage.ts';

const app = new Hono<TenetCache>();
const edgeSeconds = 300;
const expiryHeader = 'X-Tenet-Expires';

app.onError((_, context) => context.body(null, 503));

app.notFound((context) =>
  context.body(null, 404, { 'Cache-Control': 'private, no-store' })
);

async function edgeHit(request: Request) {
  try {
    const cache = await caches.open('tenet-results');
    const response = await cache.match(request);

    if (response?.status !== 200) {
      return null;
    }

    const deadline = Number(response.headers.get(expiryHeader));

    if (!Number.isSafeInteger(deadline) || deadline <= Date.now()) {
      return null;
    }

    const bytes = await readBody(response);

    if (!bytes || bytes.length <= envelopeBytes || deadline <= Date.now()) {
      return null;
    }

    return bytes;
  } catch {
    return null;
  }
}

async function populate(request: Request, bytes: ArrayBuffer, expires: number) {
  const cache = await caches.open('tenet-results');
  const remaining = Math.floor((expires - Date.now()) / 1000);

  if (remaining < 1) {
    return;
  }

  const internal = new Response(bytes, {
    headers: {
      'Cache-Control': `max-age=${Math.min(edgeSeconds, remaining)}`,
      [expiryHeader]: String(expires),
    },
  });

  await cache.put(request, internal);
}

app.get(
  '/v1/results/:host/:owner/:project/:digest',
  authenticate('ACCESS_READ_AUD'),
  async (context) => {
    const key = objectKey(context.env.CACHE_NAMESPACE, context.req.url);

    if (!key) {
      return context.body(null, 404);
    }

    const request = new Request(`https://tenet-cache.invalid/${key}`);
    const headers = { 'Content-Type': 'application/octet-stream' };
    const cached = await edgeHit(request);

    if (cached) {
      return context.body(cached, 200, headers);
    }

    const object = await context.env.RESULTS.get(key);

    if (!object) {
      return context.body(null, 404);
    }

    const expires = object.uploaded.getTime() + lifetimeMs;

    if (
      !Number.isSafeInteger(expires) ||
      expires <= Date.now() ||
      object.size <= envelopeBytes ||
      object.size > maxBytes
    ) {
      await object.body.cancel();

      return context.body(null, 404);
    }

    const bytes = await object.arrayBuffer();

    if (bytes.byteLength !== object.size || expires <= Date.now()) {
      return context.body(null, 404);
    }

    context.executionCtx.waitUntil(
      populate(request, bytes, expires).catch(() => undefined)
    );

    return context.body(bytes, 200, headers);
  }
);

app.put(
  '/v1/publish/:host/:owner/:project/:digest',
  authenticate('ACCESS_PUBLISH_AUD'),
  async (context) => {
    const key = objectKey(context.env.CACHE_NAMESPACE, context.req.url);

    if (!key) {
      return context.body(null, 404);
    }

    const bytes = await readBody(context.req.raw);

    if (!bytes) {
      return context.body(null, 413);
    }

    if (bytes.length <= envelopeBytes) {
      return context.body(null, 400);
    }

    // If-Unmodified-Since admits missing or expired objects atomically.
    // Losing a race to another publisher is an idempotent success.
    await context.env.RESULTS.put(key, bytes, {
      onlyIf: { uploadedBefore: new Date(Date.now() - lifetimeMs) },
    });

    return context.body(null, 204);
  }
);

export default app;
