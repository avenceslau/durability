import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { buildSync } from 'esbuild';
import { Miniflare } from 'miniflare';
import { identity } from '../identity.ts';
import { maxBytes } from '../protocol.ts';
import { lookup } from '../remote.ts';
import { status } from '../report.ts';

const binary = process.env.TENET_BIN ?? resolve('../target/debug/tenet');
const read = randomBytes(32).toString('hex');
const write = randomBytes(32).toString('hex');

function worker(name: string, route: string, token: string) {
  const bundle = buildSync({
    entryPoints: [`${name}/index.ts`],
    bundle: true,
    format: 'esm',
    write: false,
  });

  return {
    name,
    modules: true,
    script: bundle.outputFiles[0].text,
    compatibilityDate: '2026-07-01',
    routes: [`*/v1/${route}/*`],
    bindings: { TOKEN: token },
    kvNamespaces: { RESULTS: 'shared' },
  };
}

function commit(cwd: string) {
  const git = (...args: string[]) => execFileSync('git', args, { cwd });

  git('add', '.');
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.org',
    'commit',
    '-qm',
    'fixture'
  );
}

function fixture(root: string, name: string, source: string) {
  const cwd = join(root, name);
  cpSync(resolve('../tests/fixtures', source), cwd, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd });
  commit(cwd);

  return cwd;
}

async function run(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
) {
  const start = performance.now();
  const child = spawn(command, args, { cwd, env });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on('data', (chunk) => stdout.push(chunk));
  child.stderr.on('data', (chunk) => stderr.push(chunk));

  const code = await new Promise<number | null>((finish, reject) => {
    child.once('error', reject);
    child.once('close', finish);
  });

  return {
    code,
    out: Buffer.concat(stdout).toString(),
    err: Buffer.concat(stderr).toString(),
    ms: Math.round(performance.now() - start),
  };
}

function diagnostics(output: string) {
  if (!output) {
    return output;
  }

  const report = JSON.parse(output);

  // The CLI traverses a randomized HashMap of workspace packages.
  report.packages?.sort(
    (left: { package_name: string }, right: { package_name: string }) =>
      left.package_name.localeCompare(right.package_name)
  );

  return report;
}

test('private KV and exact Tenet comparisons', async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-'));

  const server = new Miniflare({
    host: '127.0.0.1',
    cf: false,
    workers: [
      worker('reader', 'results', read),
      worker('writer', 'publish', write),
    ],
  });

  context.after(async () => {
    await server.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  const { origin } = await server.ready;
  const kv = await server.getKVNamespace('RESULTS', 'reader');
  const key = 'f'.repeat(64);

  const put = (token: string, bytes: Uint8Array<ArrayBuffer>) =>
    fetch(`${origin}/v1/publish/${key}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}` },
      body: bytes,
    });

  assert.equal((await fetch(`${origin}/v1/results/${key}`)).status, 401);
  assert.equal((await put(read, new Uint8Array(64))).status, 401);
  assert.equal((await put(write, new Uint8Array(maxBytes + 1))).status, 413);
  assert.equal((await put(write, new Uint8Array(1))).status, 400);

  fixture(root, 'base', 'forwards-compat/base');
  fixture(root, 'head', 'forwards-compat/head');
  fixture(root, 'old', 'method_removed/base');
  fixture(root, 'new', 'method_removed/head');
  fixture(root, 'before', 'forwards_compat_typed_stub/base');
  fixture(root, 'after', 'forwards_compat_typed_stub/head');

  const invalid = fixture(root, 'invalid', 'method_removed/head');
  writeFileSync(join(invalid, 'worker.ts'), 'export class {');
  commit(invalid);

  const config = {
    PATH: process.env.PATH,
    TENET_BIN: binary,
    TENET_CACHE_URL: origin,
    TENET_CACHE_REPO: 'fixture',
    TENET_CACHE_READ_TOKEN: read,
    TENET_CACHE_WRITE_TOKEN: write,
  };

  const compare = (args: string[], overrides: NodeJS.ProcessEnv = {}) =>
    run(process.execPath, [resolve('compare.ts'), ...args], root, {
      ...config,
      ...overrides,
    });

  const keys = async () => (await kv.list()).keys;

  async function check(base: string, head: string, expected: number) {
    const direct = await run(
      binary,
      ['--base', base, '--head', head, '--format', 'json'],
      root,
      {}
    );

    assert.equal(direct.code, expected, direct.err);

    const before = await keys();
    const cold = await compare([base, head]);
    const after = await keys();
    assert.equal(
      after.length - before.length,
      expected === 2 ? 0 : 1,
      cold.err
    );

    const entry = after.find(
      (item) => !before.some((old) => old.name === item.name)
    );

    const stored = entry && (await kv.get(entry.name, 'arrayBuffer'));
    const warm = await compare([base, head]);

    assert.equal(cold.code, direct.code);
    assert.deepEqual(diagnostics(cold.out), diagnostics(direct.out));
    assert.equal(cold.err, direct.err);
    assert.equal(warm.code, cold.code);
    assert.equal(warm.out, cold.out);
    assert.equal(warm.err, cold.err);

    context.diagnostic(
      `${base} -> ${head}: exit ${expected}, direct ${direct.ms}, cold ${cold.ms}, warm ${warm.ms} ms`
    );

    if (expected === 2) {
      assert.deepEqual(await keys(), before);

      return;
    }

    assert.ok(entry?.expiration && stored);
    assert.ok(entry.expiration <= Date.now() / 1000 + 86401);
    assert.equal(Buffer.from(stored).includes('breaking_changes'), false);

    const hit = await lookup(
      {
        origin,
        repository: config.TENET_CACHE_REPO,
        read,
        write: undefined,
      },
      entry.name
    );

    assert.deepEqual(hit, { code: expected, output: Buffer.from(cold.out) });

    // A second publication would use a fresh nonce.
    assert.deepEqual(await kv.get(entry.name, 'arrayBuffer'), stored);

    return {
      key: entry.name,
      stored,
      output: cold.out,
    };
  }

  const forward = await check('base', 'head', 1);
  const typed = await check('before', 'after', 1);
  const compatible = await check('new', 'old', 0);
  const breaking = await check('old', 'new', 1);
  await check('old', 'invalid', 2);

  assert.ok(typed && forward && compatible && breaking);
  assert.match(typed.output, /InventoryRpc/);

  await kv.put(breaking.key, compatible.stored);

  const swapped = await compare(['old', 'new'], {
    TENET_CACHE_WRITE_TOKEN: '',
  });

  assert.equal(swapped.code, 1);
  assert.equal(swapped.out, breaking.output);

  const args = ['base', 'head'];
  const expected = await compare(args, { TENET_CACHE_URL: '' });
  assert.match(expected.out, /getMetrics/);
  assert.match(expected.out, /handleAdmin/);

  await compare([...args, '--env', 'preview']);
  await compare([...args, '--no-callsite-analysis']);
  await compare(args, { TENET_CACHE_REPO: 'other' });
  assert.equal((await keys()).length, 7);

  await Promise.all(
    (await keys()).map((entry) => kv.put(entry.name, 'not a result'))
  );

  async function checkFallback(url: string) {
    const fallback = await compare(args, {
      TENET_CACHE_URL: url,
      TENET_CACHE_WRITE_TOKEN: '',
    });

    assert.equal(fallback.code, 1);
    assert.deepEqual(diagnostics(fallback.out), diagnostics(expected.out));
  }

  await checkFallback(origin);
  await checkFallback('http://127.0.0.1:1');

  await kv.put(compatible.key, compatible.stored);
  writeFileSync(join(root, 'old/worker.ts'), 'export class {');

  const dirty = await compare(['new', 'old']);

  assert.equal(dirty.code, 2);
  assert.equal((await keys()).length, 7);
});

test('identity includes actual source, config, dependencies and tool bytes', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));

  const base = fixture(root, 'base', 'method_removed/base');
  const head = fixture(root, 'head', 'method_removed/head');

  const input = {
    base,
    head,
    options: ['--format', 'json'],
  };

  const key = () => identity(process.execPath, input, 'fixture');
  const original = key();

  assert.ok(original);
  assert.notEqual(identity(binary, input, 'fixture'), original);

  const other = join(root, 'other');
  const nested = join(other, 'nested');
  mkdirSync(nested, { recursive: true });
  fixture(other, 'head', 'method_removed/base');
  symlinkSync(nested, join(root, 'link'), 'dir');

  const ambiguous = { ...input, head: `${root}/link/../head` };

  assert.equal(identity(process.execPath, ambiguous, 'fixture'), null);

  appendFileSync(join(head, 'worker.ts'), '\n');
  assert.equal(key(), null);
  commit(head);

  const changed = key();
  assert.ok(changed && changed !== original);

  writeFileSync(join(head, 'tenet.json'), '{"env":"dev"}');
  commit(head);

  const configured = key();
  assert.ok(configured && configured !== changed);

  mkdirSync(join(base, 'node_modules'));
  writeFileSync(join(base, '.gitignore'), 'node_modules/\n');
  commit(base);

  const dependency = join(base, 'node_modules/types.d.ts');
  writeFileSync(dependency, 'export type Id = string;');

  const installed = key();
  assert.ok(installed);
  writeFileSync(dependency, 'export type Id = number;');
  const modified = key();
  assert.ok(modified && modified !== installed);

  writeFileSync(join(base, 'tsconfig.json'), '{"extends":"../ambient.json"}');
  commit(base);
  assert.equal(key(), null);
});

test('reject inconsistent summaries', () => {
  assert.equal(
    status(
      Buffer.from(
        JSON.stringify({
          breaking_changes: [{ type: 'MethodRemoved' }],
          summary: { classes_checked: 1, breaking_changes_count: 0 },
        })
      )
    ),
    null
  );
});
