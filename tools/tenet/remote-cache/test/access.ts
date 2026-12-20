import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import type { Miniflare } from 'miniflare';
import { assertion } from './workers.ts';

const reader = randomBytes(32).toString('hex');
const publisher = randomBytes(32).toString('hex');

export async function access(root: string, workers: Miniflare) {
  const cert = join(root, 'test.crt');
  const key = join(root, 'test.key');

  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'ignore' }
  );

  const results: number[] = [];

  const server = createServer(
    {
      cert: readFileSync(cert),
      key: readFileSync(key),
    },
    async (request, response) => {
      const client = request.headers['cf-access-client-id'];
      const secret = request.headers['cf-access-client-secret'];
      const write = request.url?.startsWith('/v1/publish/');
      const trusted = client === 'ci' && secret === publisher;

      if (!trusted && (write || client !== 'dev' || secret !== reader)) {
        results.push(403);
        response.writeHead(403).end();

        return;
      }

      const jwt = await assertion(write ? 'writer' : 'reader');

      const upstream = await workers.dispatchFetch(
        `https://cache.test${request.url}`,
        {
          method: request.method,
          headers: { 'Cf-Access-Jwt-Assertion': jwt },
          body: write ? await buffer(request) : null,
        }
      );

      results.push(upstream.status);
      response
        .writeHead(upstream.status)
        .end(Buffer.from(await upstream.arrayBuffer()));
    }
  );

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const address = server.address();

  if (!address || !(address instanceof Object)) {
    throw new Error('Missing local Access address');
  }

  return {
    server,
    results,
    origin: `https://127.0.0.1:${address.port}`,
    env: {
      NODE_EXTRA_CA_CERTS: cert,
      TENET_CACHE_CLIENT_ID: 'ci',
      TENET_CACHE_CLIENT_SECRET: publisher,
      TENET_CACHE_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
      TENET_CACHE_PUBLISH: '1',
    },
    readOnly: {
      TENET_CACHE_CLIENT_ID: 'dev',
      TENET_CACHE_CLIENT_SECRET: reader,
      TENET_CACHE_PUBLISH: '',
    },
  };
}
