import assert from 'node:assert/strict';
import test from 'node:test';
import { base, fixture, head, repository, url } from './fixture.mjs';
import { GitHubError, openGitHub } from './index.ts';

const config = 'workers/api/wrangler.jsonc';
const entry = 'workers/api/src/index.ts';
const shared = 'packages/shared/type #1.ts';

const files = {
  [config]: '{"main":"src/index.ts"}',
  [entry]: 'export type { Value } from "../../../packages/shared/type #1";',
  [shared]: 'export type Value = "π";',
  'package.json': '{"workspaces":["workers/*"]}',
  'other/logo.svg': 'not needed',
};

test('pins the first parent and reads exact paths across package boundaries only on demand', async () => {
  const api = fixture(files, {
    ...files,
    [shared]: 'export type Value = number;',
  });

  api.routes
    .get(`${repository}/commits?per_page=1`)[0]
    .parents.push({ sha: 'c'.repeat(40) });

  const source = await openGitHub({ url }, function (...args) {
    assert.equal(this, undefined);

    return api.fetcher(...args);
  });

  assert.equal(source.head.sha, head);
  assert.equal(source.base.sha, base);
  assert.match(source.base.reason, /First parent/);
  assert.equal(source.head.url, `${url}/commit/${head}`);
  assert.equal(
    source.head.fileUrl(shared, 3),
    `${url}/blob/${head}/packages/shared/type%20%231.ts#L3`
  );
  assert.deepEqual(source.head.paths, Object.keys(files).sort());
  assert.deepEqual(source.head.configs, [config]);
  assert.equal(source.usage.requests, 3);
  const before = source.usage.bytes;

  const contents = await Promise.all([
    source.head.read(entry),
    source.base.read(entry),
    source.head.read(shared),
    source.base.read(shared),
  ]);

  assert.deepEqual(contents, [
    files[entry],
    files[entry],
    files[shared],
    'export type Value = number;',
  ]);
  assert.equal(source.usage.requests, 6);
  assert.equal(
    source.usage.bytes - before,
    Buffer.byteLength(contents.slice(1).join(''))
  );
  await assert.rejects(source.head.read('packages/missing.ts'), {
    code: 'missing_file',
  });
  assert.equal(api.requests.length, 6);

  for (const request of api.requests) {
    assert.equal(new URL(request.url).origin, 'https://api.github.com');
    assert.equal(request.method, 'GET');
    assert.equal(request.redirect, 'manual');
    assert.equal(request.headers.has('authorization'), false);
  }
});

test('inventory only for a root commit, not for missing history', async () => {
  const api = fixture({
    '.cache/wrangler.toml': '',
    'node_modules/foo/wrangler.json': '',
    'api/wrangler.toml': '',
    'cloudflare.config.ts': 'throw Error("never run")',
    'site/wrangler.json': '',
  });

  const source = await openGitHub({ url }, api.fetcher);
  assert.equal(source.base, null);
  assert.deepEqual(source.head.configs, [
    'api/wrangler.toml',
    'cloudflare.config.ts',
    'site/wrangler.json',
  ]);
  assert.equal(api.requests.length, 2);
  api.routes.set(`${repository}/commits?per_page=1`, [{ sha: head }]);
  await assert.rejects(openGitHub({ url }, api.fetcher), {
    code: 'missing_history',
  });
});

test('uses the merge base, not an advanced target or the synthetic merge commit, and reads the fork', async () => {
  const api = fixture({}, files);
  const advanced = 'c'.repeat(40);
  const fork = 'contributor/renamed';

  const compare = api.addPull(7, {
    base: { sha: advanced },
    head: { sha: head, repo: { full_name: fork } },
    merge_commit_sha: 'd'.repeat(40),
  });

  api.addTree(fork, head, { [shared]: 'changed' });
  const input = { url: `${url}/pull/7/` };
  const source = await openGitHub(input, api.fetcher);
  assert.equal(source.base.sha, base);
  assert.match(source.base.reason, /Merge base/);
  assert.equal(source.head.url, `https://github.com/${fork}/commit/${head}`);
  assert.equal(await source.head.read(shared), 'changed');
  assert.equal(await source.base.read(shared), files[shared]);
  api.routes.delete(compare);
  await assert.rejects(openGitHub(input, api.fetcher), {
    code: 'missing_history',
  });
  api.routes.set(compare, { merge_base_commit: null });
  await assert.rejects(openGitHub(input, api.fetcher), {
    code: 'missing_history',
  });
});

test('a deleted fork permits the pinned head, never a same-named branch in the target', async () => {
  const api = fixture(files, files);
  api.addPull(3, {
    base: { sha: base },
    head: { sha: head, repo: null },
  });
  const input = { url: `${url}/pull/3` };
  await assert.rejects(openGitHub({ ...input, head: 'main' }, api.fetcher), {
    code: 'missing_history',
  });
  assert.equal(api.requests.length, 1);
  const source = await openGitHub(input, api.fetcher);
  assert.equal(source.head.sha, head);
  assert.equal(await source.head.read(entry), files[entry]);
});

test('same-repository PRs reuse unchanged blobs across casing but reject conflicting sizes', async () => {
  const api = fixture({}, files);
  const canonical = 'Example/Workers';
  api.addPull(1, {
    base: { sha: base },
    head: { sha: head, repo: { full_name: canonical } },
  });
  const tree = api.addTree(canonical, head, files);
  tree.tree.find((file) => file.path === config).size++;
  const source = await openGitHub({ url: `${url}/pull/1` }, api.fetcher);
  await Promise.all([source.head.read(entry), source.base.read(entry)]);
  assert.equal(source.usage.requests, 5);
  await source.base.read(config);
  await assert.rejects(source.head.read(config), { code: 'invalid_response' });
});

test('resolves both overrides before requesting either tree', async () => {
  const api = fixture(files, {});
  api.routes.set(`${repository}/commits?per_page=1&sha=release%2Fnext`, [
    { sha: head },
  ]);
  api.routes.set(`${repository}/commits?per_page=1&sha=v1`, [{ sha: base }]);

  const source = await openGitHub(
    { url, head: 'release/next', base: 'v1' },
    api.fetcher
  );

  assert.match(source.head.reason, /release\/next/);
  assert.match(source.base.reason, /v1/);
  assert.equal(source.base.sha, base);
  assert.match(
    api.requests[2].url,
    new RegExp(`/trees/${head}\\?recursive=1$`)
  );
});

test('rejects ambiguous URLs and refs before any network access', async () => {
  const api = fixture({});

  const inputs = [
    'http://github.com/a/b',
    'https://github.com:443/a/b',
    'https://github.com@elsewhere.test/a/b',
    'https://github.com.evil/a/b',
    'https://github.com/a/b/../c',
    'https://github.com/a/%2e%2e',
    'https://github.com/a/..',
    'https://github.com/a\\b/c',
    `${url}?query`,
    `${url}#anchor`,
    `${url}/pull/0`,
    `${url}/pull/1/files`,
    [url],
  ].map((value) => ({ url: value }));

  inputs.push({ url, head: '../main' }, { url, base: 'a&per_page=9' });
  await Promise.all(
    inputs.map((input) =>
      assert.rejects(openGitHub(input, api.fetcher), { code: 'invalid_input' })
    )
  );
  assert.equal(api.requests.length, 0);
});

test('never follows links, submodules, redirects or untrusted fork names', async () => {
  const api = fixture({});
  api.headTree.tree.push(
    { path: 'link', type: 'blob', mode: '120000' },
    { path: 'module', type: 'commit', mode: '160000' }
  );
  const source = await openGitHub({ url }, api.fetcher);
  assert.deepEqual(source.head.skipped, ['link', 'module']);
  assert.deepEqual(source.head.paths, []);
  await assert.rejects(source.head.read('link'), { code: 'missing_file' });
  await assert.rejects(source.head.read('module/main.ts'), {
    code: 'missing_file',
  });
  assert.equal(api.requests.length, 2);
  api.routes.set(`${repository}/pulls/5`, {
    base: { sha: base },
    head: { sha: head, repo: { full_name: '../evil' } },
  });
  await assert.rejects(openGitHub({ url: `${url}/pull/5` }, api.fetcher), {
    code: 'invalid_response',
  });
  api.routes.set(
    `${repository}/commits?per_page=1`,
    Response.redirect('https://elsewhere.test/')
  );
  await assert.rejects(openGitHub({ url }, api.fetcher), {
    code: 'unavailable',
  });
  assert.equal(api.requests.length, 4);
});

test('distinguishes unavailable input, rate limits and incomplete trees', async () => {
  const api = fixture(files);
  api.headTree.truncated = true;
  await assert.rejects(openGitHub({ url }, api.fetcher), { code: 'truncated' });
  api.headTree.truncated = false;
  api.headTree.tree.push(api.headTree.tree[0]);
  await assert.rejects(openGitHub({ url }, api.fetcher), {
    code: 'invalid_response',
  });
  await assert.rejects(openGitHub({ url: `${url}/pull/9` }, api.fetcher), {
    code: 'not_found',
  });

  const limited = new Response(null, {
    status: 403,
    headers: { 'x-ratelimit-remaining': '0' },
  });

  await assert.rejects(
    openGitHub({ url }, () => limited),
    { code: 'rate_limit' }
  );
});

test('distinguishes secondary rate limits from denied access without retry headers', async () => {
  const options = {
    status: 403,
    headers: { 'x-ratelimit-remaining': '17' },
  };

  const api = fixture({ tiny: 'x' });
  const { sha } = api.headTree.tree[0];

  const limited = Response.json(
    { message: 'You have exceeded a secondary rate limit.' },
    options
  );

  api.routes.set(`${repository}/git/blobs/${sha}`, limited);
  const source = await openGitHub({ url }, api.fetcher);
  await assert.rejects(source.head.read('tiny'), { code: 'rate_limit' });
  await assert.rejects(
    openGitHub({ url }, () =>
      Response.json({ message: 'Access denied' }, options)
    ),
    { code: 'not_found' }
  );
  await assert.rejects(
    openGitHub({ url }, () => new Response('x'.repeat(8193), options)),
    { code: 'limit' }
  );
});

test('rejects short or oversized blobs and stops streaming oversized metadata', async () => {
  const api = fixture({ short: 'x', huge: 'y' });
  api.headTree.tree[0].size = 2;
  api.headTree.tree[1].size = 1024 * 1024;
  const source = await openGitHub({ url }, api.fetcher);
  await assert.rejects(source.head.read('huge'), { code: 'limit' });
  assert.equal(api.requests.length, 2);
  await assert.rejects(source.head.read('short'), { code: 'truncated' });
  let cancelled = false;

  const stream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(1024 * 1024));
    },
    cancel() {
      cancelled = true;
    },
  });

  await assert.rejects(
    openGitHub({ url }, () => new Response(stream)),
    { code: 'limit' }
  );
  assert.ok(cancelled);
});

test('the byte budget spans both revisions but not other requests', async () => {
  const entries = Array.from({ length: 24 }, (_, index) => [
    String(index),
    String(index).padStart(512 * 1024, 'x'),
  ]);

  const api = fixture(
    Object.fromEntries(entries.slice(0, 12)),
    Object.fromEntries(entries.slice(12))
  );

  const source = await openGitHub({ url }, api.fetcher);

  const reads = [source.head, source.base].flatMap((revision) =>
    revision.paths.map((path) => revision.read(path))
  );

  await assert.rejects(Promise.all(reads), { code: 'limit' });
  assert.equal(source.usage.requests, 26);
  assert.ok(source.usage.bytes < 12 * 1024 * 1024);

  const other = await openGitHub({ url }, api.fetcher);
  assert.equal(await other.head.read('0'), entries[0][1]);
  assert.equal(other.usage.requests, 4);
});

test('concurrent reads cannot exceed the shared request budget', async () => {
  const entries = Array.from({ length: 60 }, (_, index) => [
    String(index),
    String(index),
  ]);

  const api = fixture(Object.fromEntries(entries));
  let active = 0;
  let peak = 0;

  const source = await openGitHub({ url }, async (...args) => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;

    return api.fetcher(...args);
  });

  const reads = await Promise.allSettled(
    source.head.paths.map((path) => source.head.read(path))
  );

  assert.equal(peak, 1);
  assert.equal(api.requests.length, 48);
  assert.equal(reads[45].status, 'fulfilled');
  assert.ok(reads[46].reason instanceof GitHubError);
  assert.equal(reads[46].reason.code, 'limit');
});
