import assert from 'node:assert/strict';
import test from 'node:test';
import { Miniflare } from 'miniflare';
import { maxBytes } from '../protocol.ts';
import { assertion, worker } from './workers.ts';

test('Access, immutable R2 publication, edge isolation and expiry', async (context) => {
  const misconfigured = worker('same-audience');
  misconfigured.bindings.ACCESS_PUBLISH_AUD =
    misconfigured.bindings.ACCESS_READ_AUD;

  const isolated = worker('isolated');
  isolated.bindings.CACHE_NAMESPACE = 'other-deployment';

  const server = new Miniflare({
    host: '127.0.0.1',
    cf: false,
    workers: [
      worker(),
      isolated,
      misconfigured,
      worker('near-expiry', 604740),
      worker('future', 604801),
      worker('no-cache'),
      { ...worker('no-bucket'), r2Buckets: {} },
    ],
  });

  context.after(() => server.dispose());

  const bucket = await server.getR2Bucket('RESULTS', 'cache');
  const edge = await (await server.getCaches()).open('tenet-results');
  const digest = 'f'.repeat(64);
  const object = `fixture/v1/${digest}`;
  const internal = `https://tenet-cache.invalid/${object}`;
  const reader = await assertion('reader');
  const writer = await assertion('writer');
  const ciphertext = new Uint8Array(64).fill(1);
  const replacement = new Uint8Array(64).fill(2);

  const get = (jwt: string, host = 'cache', query = '') =>
    server.dispatchFetch(`https://${host}.test/v1/results/${digest}${query}`, {
      headers: { 'Cf-Access-Jwt-Assertion': jwt },
    });

  const put = (jwt: string, bytes: Uint8Array<ArrayBuffer>, host = 'cache') =>
    server.dispatchFetch(`https://${host}.test/v1/publish/${digest}`, {
      method: 'PUT',
      headers: { 'Cf-Access-Jwt-Assertion': jwt },
      body: bytes,
    });

  assert.equal((await get(reader)).status, 404);
  assert.equal((await put(reader, ciphertext)).status, 401);
  assert.equal((await put(reader, ciphertext, 'same-audience')).status, 503);
  assert.equal((await put(writer, new Uint8Array(maxBytes + 1))).status, 413);
  assert.equal((await put(writer, new Uint8Array(1))).status, 400);
  assert.equal(await edge.match(internal), undefined);
  assert.equal(await bucket.head(object), null);

  const failed = await get(reader, 'no-bucket');

  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get('cache-control'), 'private, no-store');
  assert.equal(await edge.match(internal), undefined);
  assert.equal((await put(writer, ciphertext)).status, 204);

  const published = await bucket.head(object);

  assert.ok(published);
  assert.equal((await put(writer, replacement)).status, 204);
  assert.equal((await bucket.head(object))?.version, published.version);
  assert.equal((await get(reader, 'no-cache')).status, 200);
  assert.equal(await edge.match(internal), undefined);

  const cold = await get(reader, 'cache', '?ignore=1');

  assert.equal(cold.status, 200);
  assert.equal(cold.headers.get('cache-control'), 'private, no-store');
  assert.equal(cold.headers.has('X-Tenet-Expires'), false);
  assert.deepEqual(new Uint8Array(await cold.arrayBuffer()), ciphertext);

  const cached = await edge.match(internal);

  assert.ok(cached);
  assert.equal(cached.headers.get('Cache-Control'), 'max-age=300');
  assert.equal(
    Number(cached.headers.get('X-Tenet-Expires')),
    published.uploaded.getTime() + 604800000
  );

  const hot = await get(reader, 'no-bucket', '?ignore=2');

  assert.equal(hot.status, 200);
  assert.equal(hot.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(new Uint8Array(await hot.arrayBuffer()), ciphertext);

  assert.equal((await get(reader, 'isolated')).status, 404);

  const unsigned = await server.dispatchFetch(
    `https://cache.test/v1/results/${digest}`,
    {
      headers: {
        'CF-Access-Client-Id': 'ci',
        'CF-Access-Client-Secret': 'unverified',
      },
    }
  );

  assert.equal(unsigned.status, 401);

  const invalid = [
    '',
    'unsigned',
    writer,
    await assertion('reader', ''),
    await assertion('reader', '0s'),
    await assertion('reader', '5m', 'https://other.cloudflareaccess.com'),
  ];

  const denied = await Promise.all(invalid.map((jwt) => get(jwt)));

  for (const response of denied) {
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }

  await edge.delete(internal);
  assert.equal((await get(reader, 'near-expiry')).status, 200);

  const nearExpiry = await edge.match(internal);

  assert.ok(nearExpiry);
  assert.match(
    nearExpiry.headers.get('Cache-Control') ?? '',
    /^max-age=([1-9]|[1-5]\d|60)$/
  );
  assert.equal((await get(reader, 'future')).status, 404);
  assert.equal((await put(writer, replacement, 'future')).status, 204);

  const replaced = await bucket.get(object);

  assert.ok(replaced);
  assert.deepEqual(new Uint8Array(await replaced.arrayBuffer()), replacement);
});
