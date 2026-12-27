import assert from 'node:assert/strict';
import test from 'node:test';
import { base, fixture, head, repository, url } from './fixture.mjs';
import { GitHubError, openGitHub } from './index.ts';

const raw = 'https://raw.githubusercontent.com';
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

  assert.deepEqual(
    api.requests.slice(3).map((request) => request.url),
    [
      `${raw}/${repository}/${head}/${entry}`,
      `${raw}/${repository}/${head}/packages/shared/type%20%231.ts`,
      `${raw}/${repository}/${base}/packages/shared/type%20%231.ts`,
    ]
  );

  for (const request of api.requests.slice(0, 3)) {
    assert.equal(new URL(request.url).origin, 'https://api.github.com');
  }

  for (const request of api.requests) {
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
  const unchanged = 'export const original = true;';
  const api = fixture({}, { [shared]: 'original', [entry]: unchanged });
  const advanced = 'c'.repeat(40);
  const fork = 'contributor/renamed';

  const compare = api.addPull(7, {
    base: { sha: advanced },
    head: { sha: head, repo: { full_name: fork } },
    merge_commit_sha: 'd'.repeat(40),
  });

  api.addTree(fork, head, { [shared]: 'changed', 'renamed.ts': unchanged });
  const input = { url: `${url}/pull/7/` };
  const source = await openGitHub(input, api.fetcher);
  assert.equal(source.base.sha, base);
  assert.match(source.base.reason, /Merge base/);
  assert.equal(source.head.url, `https://github.com/${fork}/commit/${head}`);
  assert.equal(await source.head.read(shared), 'changed');
  assert.equal(await source.base.read(shared), 'original');
  const before = source.usage.requests;

  const reads = await Promise.all([
    source.head.read('renamed.ts'),
    source.base.read(entry),
  ]);

  assert.deepEqual(reads, [unchanged, unchanged]);
  assert.equal(source.usage.requests, before + 1);
  assert.equal(api.requests.at(-1).url, `${raw}/${fork}/${head}/renamed.ts`);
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
  const api = fixture({ [entry]: 'deleted fork' }, files);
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
  assert.equal(await source.head.read(entry), 'deleted fork');
});

test('same-repository PRs reuse unchanged blobs across casing but reject conflicting sizes', async () => {
  const contents = { ...files, [entry]: 'export const canonical = true;' };
  const api = fixture({}, contents);
  const canonical = 'Example/Workers';
  api.addPull(1, {
    base: { sha: base },
    head: { sha: head, repo: { full_name: canonical } },
  });
  const tree = api.addTree(canonical, head, contents);
  tree.tree.find((file) => file.path === config).size++;
  const source = await openGitHub({ url: `${url}/pull/1` }, api.fetcher);
  await Promise.all([source.head.read(entry), source.base.read(entry)]);
  assert.equal(source.usage.requests, 5);
  await source.base.read(config);
  await assert.rejects(source.head.read(config), { code: 'invalid_response' });
});

test('reuses verified content across calls only after looking up its SHA in the pinned tree', async () => {
  const path = 'a/%2e%2e/?#π.ts';
  const content = '\ufeffexport const value = "π";';
  const api = fixture({ [path]: content });
  const first = await openGitHub({ url }, api.fetcher);
  assert.equal(await first.head.read(path), content);
  assert.equal(
    api.requests.at(-1).url,
    `${raw}/${repository}/${head}/a/%252e%252e/%3F%23%CF%80.ts`
  );

  const renamed = fixture({ [entry]: content });
  const second = await openGitHub({ url }, renamed.fetcher);
  const before = second.usage;
  assert.equal(await second.head.read(entry), content);
  assert.deepEqual(second.usage, before);
  assert.equal(renamed.requests.length, 2);
  await assert.rejects(second.head.read(path), { code: 'missing_file' });

  renamed.headTree.tree[0].size++;
  const conflict = await openGitHub({ url }, renamed.fetcher);
  await assert.rejects(conflict.head.read(entry), { code: 'invalid_response' });
});

for (const [content, response, code] of [
  ['redirect', Response.redirect('https://elsewhere.test/'), 'unavailable'],
  ['invalid UTF-8', new Uint8Array(13).fill(255), 'unavailable'],
  ['SHA mismatch', 'wrong source', 'invalid_response'],
]) {
  test(`raw ${content} fails without populating the cache`, async () => {
    const api = fixture({ sample: content });
    const route = `${repository}/git/blobs/${api.headTree.tree[0].sha}`;
    api.routes.set(route, response);
    const source = await openGitHub({ url }, api.fetcher);
    await assert.rejects(source.head.read('sample'), { code });
    assert.equal(source.usage.requests, 3);
    api.routes.set(route, content);
    const retry = await openGitHub({ url }, api.fetcher);
    assert.equal(await retry.head.read('sample'), content);
    assert.equal(retry.usage.requests, 3);
  });
}

test('only the last 64 verified blobs survive across calls', async () => {
  const entries = Array.from({ length: 65 }, (_, index) => [
    String(index),
    `source ${index}`,
  ]);

  const api = fixture(Object.fromEntries(entries));
  const first = await openGitHub({ url }, api.fetcher);
  const second = await openGitHub({ url }, api.fetcher);
  await Promise.all(first.head.paths.slice(0, 32).map(first.head.read));
  await Promise.all(second.head.paths.slice(32).map(second.head.read));

  const warm = await openGitHub({ url }, api.fetcher);
  await warm.head.read(warm.head.paths[1]);
  assert.equal(warm.usage.requests, 2);
  await warm.head.read(warm.head.paths[0]);
  assert.equal(warm.usage.requests, 3);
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
  api.headTree.tree[0].path = '\ud800';
  await assert.rejects(openGitHub({ url }, api.fetcher), {
    code: 'invalid_response',
  });
  api.headTree.tree[0].path = config;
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

test('a failed download does not reject the next queued file', async () => {
  const api = fixture({
    broken: 'unavailable content',
    other: 'independent Worker',
  });

  const { sha } = api.headTree.tree[0];
  api.routes.set(
    `${repository}/git/blobs/${sha}`,
    new Response(null, { status: 404 })
  );
  const source = await openGitHub({ url }, api.fetcher);
  const broken = source.head.read('broken');
  const other = source.head.read('other');

  await assert.rejects(broken, { code: 'not_found' });
  assert.equal(await other, 'independent Worker');
  assert.equal(source.usage.requests, 4);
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

test('the byte budget spans both revisions and cache hits but not other requests', async () => {
  const entries = Array.from({ length: 23 }, (_, index) => [
    String(index),
    String(index).padStart(512 * 1024, 'x'),
  ]);

  const api = fixture(
    {
      ...Object.fromEntries(entries.slice(0, 12)),
      cached: 'c'.repeat(128 * 1024),
    },
    { ...Object.fromEntries(entries.slice(12)), last: 'y'.repeat(384 * 1024) }
  );

  const initial = await openGitHub({ url }, api.fetcher);
  await initial.head.read('cached');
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

  const warm = await openGitHub({ url }, api.fetcher);
  await Promise.all(warm.head.paths.slice(0, 46).map(warm.head.read));
  await assert.rejects(warm.head.read(warm.head.paths[46]), { code: 'limit' });
  assert.equal(warm.usage.requests, 2);
});
