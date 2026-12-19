import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { check } from './getting-started/check.ts';

test('protected example stores a word count in SQLite', async (context) => {
  const bundle = await build({
    entryPoints: ['./getting-started/worker.ts'],
    bundle: true,
    format: 'esm',
    external: ['cloudflare:*'],
    write: false,
  });

  const [script] = bundle.outputFiles;
  assert.ok(script);

  const token = crypto.randomUUID();

  const worker = new Miniflare({
    host: '127.0.0.1',
    compatibilityDate: '2026-07-07',
    modules: true,
    script: script.text,
    bindings: { RUN_TOKEN: token },
    durableObjects: {
      JOBS: { className: 'Jobs', useSQLite: true },
    },
  });

  context.after(() => worker.dispose());

  const { origin } = await worker.ready;
  const denied = await fetch(`${origin}/jobs/example`);
  assert.equal(denied.status, 401);

  const wrong = await fetch(`${origin}/jobs/example`, {
    method: 'POST',
    headers: { Authorization: 'Bearer incorrect' },
  });

  assert.equal(wrong.status, 401);

  await check(origin, token);
});

test('rejects a non-202 submission without polling', async () => {
  const methods: string[] = [];

  await assert.rejects(
    check('https://example.invalid', 'test', async (_url, options) => {
      methods.push(options?.method ?? 'GET');

      return new Response(null);
    }),
    /200 !== 202/
  );

  assert.deepEqual(methods, ['POST']);
});

test('stops after twelve pending reads', { timeout: 3000 }, async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });

  let reads = 0;

  const pending = check(
    'https://example.invalid',
    'test',
    async (url, options) => {
      if (options?.method === 'POST') {
        const id = String(url).split('/').at(-1);

        return Response.json({ id }, { status: 202 });
      }

      reads++;

      return Response.json({ status: 'pending' });
    }
  );

  const failure = assert.rejects(pending, /still pending/);

  const clock = setInterval(() => context.mock.timers.tick(1000), 5);
  context.after(() => clearInterval(clock));

  await failure;
  assert.equal(reads, 12);
});
