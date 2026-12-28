import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { base, fixture, head, repository, url } from '../github/fixture.mjs';
import { runtimeOptions } from './miniflare.mjs';

const { outputFiles } = await build({
  entryPoints: ['src/app/index.ts'],
  bundle: true,
  format: 'esm',
  external: ['cloudflare:workers', 'node:*', '*.wasm'],
  write: false,
});

const file = 'src/api.ts';
const model = 'src/model.ts';
const before = {
  'wrangler.json': JSON.stringify({ main: file }),
  [file]: `import { WorkerEntrypoint } from 'cloudflare:workers';
import type { Value } from './model';
export class Api extends WorkerEntrypoint {
  put(value: Value): void { throw Error('must never execute'); }
}`,
  [model]: 'export type Value = string;',
};
const breaking = { ...before, [model]: 'export type Value = number;' };
const compatible = {
  ...before,
  [file]: before[file].replace('put(', 'ping(): void {}\n  put('),
};

function project(github, files, full_name = repository, id = 1) {
  const repo = {
    id,
    full_name,
    private: false,
  };
  const pull = {
    number: 7,
    state: 'open',
    base: { sha: base, repo },
    head: { sha: head, repo },
  };
  github.routes.set(`${full_name}/pulls/7`, structuredClone(pull));
  for (const [sha, tree] of [
    [base, before],
    [head, files],
  ]) {
    github.routes.set(`${full_name}/commits?per_page=1&sha=${sha}`, [{ sha }]);
    github.addTree(full_name, sha, tree);
  }
  return {
    action: 'synchronize',
    installation: { id: 8 },
    number: 7,
    repository: repo,
    pull_request: pull,
  };
}

function local(context, files, onRead) {
  const github = fixture({});
  const event = project(github, files);
  const secret = randomBytes(32).toString('hex');
  const outbound = [];
  const worker = new Miniflare({
    ...runtimeOptions('app.mjs', outputFiles[0].text),
    bindings: { WEBHOOK_SECRET: secret },
    durableObjects: { PULLS: { className: 'PullRequest', useSQLite: true } },
    outboundService(request) {
      outbound.push(request.url);
      return new Response(null, { status: 403 });
    },
    serviceBindings: {
      async MOCK_GITHUB(request) {
        await onRead?.(github, request);
        return github.fetcher(request.url, {
          method: request.method,
          headers: Object.fromEntries(request.headers),
        });
      },
    },
  });
  context.after(async () => {
    await worker.dispose();
    assert.deepEqual(outbound, []);
    for (const request of github.requests) {
      assert.equal(request.method, 'GET');
      assert.equal(request.headers.get('authorization'), null);
      assert.equal(new URL(request.url).origin, 'https://api.github.com');
    }
  });

  const delivery = randomUUID();
  async function send({
    body = JSON.stringify(event),
    signedBody = body,
    headers,
    status = 200,
  } = {}) {
    const signature = createHmac('sha256', secret)
      .update(signedBody)
      .digest('hex');
    const response = await worker.dispatchFetch('http://localhost/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-delivery': delivery,
        'x-github-event': 'pull_request',
        'x-hub-signature-256': `sha256=${signature}`,
        ...headers,
      },
      body,
    });
    const text = await response.text();
    assert.equal(response.status, status, text);
    return JSON.parse(text);
  }
  return {
    send,
    github,
    event,
  };
}

test('requires a valid signature over the original bytes and a supported PR before reading', async (context) => {
  const { send, github, event } = local(context, compatible);
  for (const value of ['', 'sha256=oops', `sha256=${'0'.repeat(64)}`]) {
    await send({ headers: { 'x-hub-signature-256': value }, status: 401 });
  }
  await send({ signedBody: JSON.stringify(event, null, 2), status: 401 });
  await send({ body: 'not JSON', status: 422 });
  await send({ headers: { 'x-github-event': 'push' }, status: 400 });
  await send({ headers: { 'x-github-delivery': '' }, status: 400 });
  await send({ body: 'x'.repeat(65537), status: 413 });
  event.pull_request.head.sha = 'main';
  await send({ status: 422 });
  event.pull_request.head.sha = head;
  event.pull_request.head.repo = { ...event.repository, id: 99 };
  await send({ status: 422 });
  assert.equal(github.requests.length, 0);
});

test('additive RPC: concurrent duplicates and replay with a different header run once', async (context) => {
  const { github, send, event } = local(context, compatible);
  const responses = await Promise.all([send(), send()]);
  const first = responses.find(({ check }) => check);
  assert.equal(first.status, 'no_breaking_changes');
  assert.equal(first.check.conclusion, 'success');
  assert.equal(first.check.head_sha, head);
  assert.match(first.check.output.summary, /2\/2 methods/);
  assert.deepEqual(
    responses.find(({ check }) => !check),
    { status: 'duplicate' }
  );
  const replay = await send({ headers: { 'x-github-delivery': randomUUID() } });
  assert.deepEqual(replay, { status: 'duplicate' });
  event.pull_request.head.sha = 'c'.repeat(40);
  assert.deepEqual(await send(), { status: 'duplicate' });
  assert.equal(github.requests.length, 10);
});

test('an in-flight revision rejects duplicates without waiting for GitHub', async (context) => {
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { send } = local(context, compatible, () => {
    started.resolve();
    return resume.promise;
  });
  const first = send();
  try {
    await Promise.race([started.promise, first]);
    const duplicate = send({ headers: { 'x-github-delivery': randomUUID() } });
    assert.deepEqual(
      await Promise.race([duplicate, delay(3000, 'blocked', { ref: false })]),
      { status: 'duplicate' }
    );
  } finally {
    resume.resolve();
    assert.equal((await first).status, 'no_breaking_changes');
  }
});

test('same delivery, PR and SHAs in separate repositories stay isolated', async (context) => {
  const { send, github } = local(context, breaking);
  const other = project(github, compatible, 'other/workers', 2);
  const [changed, clean] = await Promise.all([
    send(),
    send({ body: JSON.stringify(other) }),
  ]);
  assert.equal(clean.check.conclusion, 'success');
  assert.equal(changed.status, 'breaking');
  assert.equal(changed.check.conclusion, 'failure');
  const { annotations, summary } = changed.check.output;
  assert.ok(summary.includes(`${url}/blob/${head}/${file}#L4`));
  assert.equal(annotations.length, 1);
  assert.match(
    annotations[0].message,
    /ParameterTypeChanged: Api\.put\.value .*from 'string' to 'number'/
  );
  assert.equal(annotations[0].path, file);
  assert.equal(annotations[0].start_line, 4);
  assert.equal(annotations[0].end_line, 4);
  assert.equal(annotations[0].start_column, 7);
  assert.equal(annotations[0].end_column, 7);
});

test('partial coverage retains a real finding without claiming a complete comparison', async (context) => {
  const { send } = local(context, {
    ...breaking,
    'cloudflare.config.ts': 'throw Error()',
  });
  const { status, check } = await send();
  assert.equal(status, 'incomplete');
  assert.equal(check.conclusion, 'failure');
  assert.match(check.output.summary, /executable/);
  assert.equal(check.output.annotations[0].start_line, 4);
  assert.deepEqual(await send(), { status: 'duplicate' });
});

test('a temporary config outage preserves other findings and permits redelivery', async (context) => {
  const config = 'extra/wrangler.json';
  const extra = {
    [config]: JSON.stringify({ main: 'entry.ts' }),
    'extra/entry.ts': `import { WorkerEntrypoint } from 'cloudflare:workers';
export class Extra extends WorkerEntrypoint { ping(): void {} }`,
  };
  const { send, github } = local(context, { ...extra, ...breaking });
  const { tree } = github.addTree(repository, base, { ...extra, ...before });
  const { sha } = tree.find(({ path }) => path === config);
  const blob = `${repository}/git/blobs/${sha}`;
  github.routes.set(blob, new Response(null, { status: 503 }));

  const partial = await send();
  assert.equal(partial.status, 'incomplete');
  assert.equal(partial.retryable, true);
  assert.match(partial.check.output.summary, /GitHub status 503/);
  assert.equal(partial.check.output.annotations[0]?.path, file);

  github.routes.set(blob, extra[config]);
  const recovered = await send();
  assert.equal(recovered.status, 'breaking');
  assert.equal(recovered.retryable, false);
  assert.match(recovered.check.output.summary, /2\/2 Workers/);
  assert.deepEqual(await send(), { status: 'duplicate' });
});

test('caps the preview at one batch of annotations and reports the total', async (context) => {
  const methods = Array.from(
    { length: 51 },
    (_, index) => `put${index}(value: Value): void {}`
  ).join('\n');
  const source = before[file].replace(/put\(.*\}/, methods);
  const { send, github } = local(context, { ...breaking, [file]: source });
  github.addTree(repository, base, { ...before, [file]: source });
  const { check } = await send();
  assert.equal(check.conclusion, 'failure');
  assert.match(check.output.summary, /Breaking changes found: 51/);
  assert.match(check.output.summary, /first 50/);
  assert.equal(check.output.annotations.length, 50);
});

test('removed class links to base rather than annotating the wrong head line', async (context) => {
  const { send } = local(context, {
    ...before,
    [file]: before[file].replace('Api', 'Store'),
  });
  const { check } = await send();
  assert.equal(check.conclusion, 'failure');
  assert.ok(check.output.summary.includes(`${url}/blob/${base}/${file}#L3`));
  assert.deepEqual(check.output.annotations, []);
});

for (const [name, files, reason] of [
  [
    'unsupported config',
    { ...compatible, 'cloudflare.config.ts': 'throw Error()' },
    /executable/,
  ],
  [
    'oversize dependency',
    { ...before, [model]: ' '.repeat(513 * 1024) },
    /blob exceeds/,
  ],
  [
    'missing import',
    { ...before, [model]: `export type { Value } from './absent';` },
    /Missing import/,
  ],
  [
    'malformed input',
    { ...before, [file]: 'export {' },
    /Failed to parse TypeScript file: src\/api\.ts: Expected `\}` but found `EOF`/,
  ],
  ['missing head Worker', {}, /0\/0 Workers/],
]) {
  test(`${name} cannot pass`, async (context) => {
    const { send, github } = local(context, files);
    const { status, check } = await send();
    assert.equal(status, 'incomplete');
    assert.equal(check.conclusion, 'failure');
    assert.match(check.output.summary, reason);
    assert.ok(github.requests.length <= 10);
  });
}

test('an incomplete tree never produces a clean check; a failed fetch can retry', async (context) => {
  const { send, github } = local(context, compatible);
  const tree = github.routes.get(`${repository}/git/trees/${head}?recursive=1`);
  tree.truncated = true;
  const { status, error, check } = await send();
  assert.equal(status, 'incomplete');
  assert.match(error, /Incomplete GitHub tree/);
  assert.equal(check, undefined);
  tree.truncated = false;
  assert.equal((await send()).check.conclusion, 'success');
});

test('a different commit at a pinned SHA stops before fetching its tree', async (context) => {
  const { send, github } = local(context, compatible);
  github.routes.set(`${repository}/commits?per_page=1&sha=${head}`, [
    { sha: base },
  ]);
  const { status, error, check } = await send();
  assert.equal(status, 'incomplete');
  assert.match(error, /requested commit/);
  assert.equal(check, undefined);
  assert.equal(github.requests.length, 2);
});

for (const side of ['base', 'head']) {
  test(`discards checks if the ${side} moves during analysis`, async (context) => {
    const { send } = local(context, compatible, (github, request) => {
      if (request.url.includes('/git/blobs/')) {
        github.routes.get(`${repository}/pulls/7`)[side].sha = 'c'.repeat(40);
      }
    });
    assert.deepEqual(await send(), { status: 'stale' });
  });
}

test('out-of-order event stops before retrieving any files', async (context) => {
  const { send, github } = local(context, compatible);
  github.routes.get(`${repository}/pulls/7`).head.sha = 'c'.repeat(40);
  assert.deepEqual(await send(), { status: 'stale' });
  assert.equal(github.requests.length, 1);
});
