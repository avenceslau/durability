import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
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
import { Miniflare } from 'miniflare';
import { identity } from '../identity.ts';
import { status } from '../report.ts';
import { access } from './access.ts';
import { linkWorkspace } from './pnpm.ts';
import { worker } from './workers.ts';

const binary = process.env.TENET_BIN ?? resolve('../target/debug/tenet');
const repository = 'github.com/acme/payments';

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
  cpSync(resolve('../tests/fixtures', source), cwd, {
    recursive: true,
  });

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

test('private R2 and exact Tenet comparisons', async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-'));

  const server = new Miniflare({
    host: '127.0.0.1',
    cf: false,
    workers: [worker()],
  });

  const gateway = await access(root, server);

  context.after(async () => {
    gateway.server.close();
    await server.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  const bucket = await server.getR2Bucket('RESULTS', 'cache');
  const edge = await (await server.getCaches()).open('tenet-results');

  fixture(root, 'base', 'forwards-compat/base');
  const headCheckout = fixture(root, 'head', 'forwards-compat/head');
  execFileSync(
    'git',
    ['remote', 'add', 'origin', 'git@github.com:acme/payments.git'],
    {
      cwd: headCheckout,
    }
  );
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
    TENET_CACHE_URL: gateway.origin,
    TENET_CACHE_REPO: repository,
    ...gateway.env,
  };

  const compare = (args: string[], overrides: NodeJS.ProcessEnv = {}) =>
    run(process.execPath, [resolve('compare.ts'), ...args], root, {
      ...config,
      ...overrides,
    });

  const keys = async () =>
    (await bucket.list()).objects.map((item) => item.key);

  async function check(base: string, head: string, expected: number) {
    const direct = await run(
      binary,
      ['--base', base, '--head', head, '--format', 'json'],
      root,
      {}
    );

    assert.equal(direct.code, expected, direct.err);

    const before = await keys();
    gateway.results.length = 0;

    const cold = await compare([base, head]);
    const after = await keys();

    assert.equal(
      after.length - before.length,
      expected === 2 ? 0 : 1,
      cold.err
    );

    const entry = after.find((key) => !before.includes(key));

    const stored = entry && (await bucket.get(entry));
    const warm = await compare([base, head], gateway.readOnly);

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
      assert.deepEqual(gateway.results, [404, 404]);
      assert.deepEqual(await keys(), before);

      return;
    }

    assert.deepEqual(gateway.results, [404, 204, 200]);
    assert.ok(entry && stored);
    assert.ok(entry.startsWith(`fixture/v1/${repository}/`));

    const bytes = await stored.arrayBuffer();

    assert.equal(Buffer.from(bytes).includes('breaking_changes'), false);

    return {
      key: entry,
      stored: bytes,
      output: cold.out,
    };
  }

  const readOnly = await compare(['old', 'new'], {
    ...gateway.readOnly,
    TENET_CACHE_PUBLISH: '1',
  });

  assert.equal(readOnly.code, 1);
  assert.deepEqual(gateway.results, [404, 403]);
  assert.deepEqual(await keys(), []);

  const forward = await check('base', 'head', 1);
  const typed = await check('before', 'after', 1);
  const compatible = await check('new', 'old', 0);
  const breaking = await check('old', 'new', 1);
  await check('old', 'invalid', 2);

  assert.ok(typed && forward && compatible && breaking);
  assert.match(typed.output, /InventoryRpc/);

  await context.test('partial findings cannot be published or replayed', () => {
    const report = JSON.parse(forward.output);
    const { forward: mode, skipped_packages } = report.coverage;
    const coverage = { forward: mode, skipped_packages };
    const unresolved = [{ file: 'worker.ts', line: 12 }];

    for (const [markers, expected] of [
      [{}, 1],
      [{ incomplete: false, unresolved_callers: [] }, 1],
      [{ incomplete: true }, null],
      [{ unresolved_callers: unresolved }, null],
      [{ incomplete: true, unresolved_callers: unresolved }, null],
      [{ incomplete: true, unresolved_callers: [] }, null],
      [{ incomplete: false, unresolved_callers: unresolved }, null],
      [{ incomplete: null }, null],
      [{ incomplete: 'false' }, null],
      [{ unresolved_callers: null }, null],
      [{ unresolved_callers: { length: 0 } }, null],
    ] as const) {
      report.coverage = { ...coverage, ...markers };
      const output = Buffer.from(JSON.stringify(report));

      assert.equal(
        status(output),
        expected,
        `Unexpected cache status for ${JSON.stringify(markers)}`
      );
    }
  });

  gateway.results.length = 0;

  const denied = await compare(['old', 'new'], {
    TENET_CACHE_CLIENT_SECRET: 'invalid',
  });

  assert.deepEqual(gateway.results, [403]);
  assert.equal(denied.code, 1);
  assert.equal(denied.out, breaking.output);

  await edge.delete(`https://tenet-cache.invalid/${breaking.key}`);
  await bucket.put(breaking.key, compatible.stored);

  const swapped = await compare(['old', 'new'], gateway.readOnly);

  assert.equal(swapped.code, 1);
  assert.equal(swapped.out, breaking.output);

  const args = ['base', 'head'];
  const expected = await compare(args, { TENET_CACHE_URL: '' });
  assert.match(expected.out, /getMetrics/);
  assert.match(expected.out, /handleAdmin/);

  gateway.results.length = 0;
  const missing = await compare([...args, '--env', 'preview']);

  assert.equal(missing.code, 2);
  assert.match(missing.err, /Unknown Wrangler environment 'preview'/);
  assert.deepEqual(gateway.results, [404]);

  gateway.results.length = 0;
  const conservative = await compare([...args, '--no-callsite-analysis']);

  assert.equal(conservative.code, 1);
  assert.deepEqual(gateway.results, [404, 204]);
  gateway.results.length = 0;

  const detected = await compare(args, {
    TENET_CACHE_REPO: undefined,
    ...gateway.readOnly,
  });

  assert.equal(detected.out, forward.output);
  assert.deepEqual(gateway.results, [200]);

  gateway.results.length = 0;

  const invalidRepo = await compare(args, {
    TENET_CACHE_REPO: '../unsafe',
    GITHUB_REPOSITORY: 'acme/payments',
  });

  assert.equal(invalidRepo.code, 1);
  assert.deepEqual(gateway.results, []);

  gateway.results.length = 0;

  const other = await compare(args, {
    TENET_CACHE_REPO: undefined,
    GITHUB_REPOSITORY: 'acme/payments',
    GITHUB_SERVER_URL: 'https://git.example.org',
  });

  assert.deepEqual(gateway.results, [404, 204]);
  assert.deepEqual(diagnostics(other.out), diagnostics(forward.output));

  const enterprise = (await keys()).find((key) =>
    key.startsWith('fixture/v1/git.example.org/acme/payments/')
  );

  assert.ok(enterprise);
  assert.notEqual(enterprise.split('/').at(-1), forward.key.split('/').at(-1));

  await edge.delete(`https://tenet-cache.invalid/${forward.key}`);
  await bucket.put(forward.key, 'not a result');

  async function checkFallback(url: string) {
    const fallback = await compare(args, {
      TENET_CACHE_URL: url,
      ...gateway.readOnly,
    });

    assert.equal(fallback.code, 1);
    assert.deepEqual(diagnostics(fallback.out), diagnostics(expected.out));
  }

  await checkFallback(gateway.origin);
  assert.equal(
    await edge.match(`https://tenet-cache.invalid/${forward.key}`),
    undefined
  );
  await checkFallback('https://127.0.0.1:1');

  const beforeDirty = await keys();
  writeFileSync(join(root, 'old/worker.ts'), 'export class {');

  const dirty = await compare(['new', 'old']);

  assert.equal(dirty.code, 2);
  assert.deepEqual(await keys(), beforeDirty);

  await context.test('pnpm links bypass twice; copies hit', async () => {
    const base = fixture(root, 'pnpm-base', 'monorepo_basic/base');
    const head = fixture(root, 'pnpm-head', 'monorepo_basic/head');
    const links = [...linkWorkspace(base), ...linkWorkspace(head)];
    const checkouts = ['pnpm-base', 'pnpm-head'];
    gateway.results.length = 0;

    const first = await compare(checkouts);
    const repeat = await compare(checkouts);

    assert.deepEqual(gateway.results, []);
    assert.equal(first.code, 1);
    assert.match(first.out, /Required property `email` removed/);
    assert.match(first.err, /cache bypassed: .*symlink/i);
    assert.equal(repeat.err, first.err);
    assert.equal(repeat.code, first.code);
    assert.deepEqual(diagnostics(repeat.out), diagnostics(first.out));

    for (const { link, source } of links) {
      rmSync(link);
      cpSync(source, link, { recursive: true });
    }

    const prepared = await check('pnpm-base', 'pnpm-head', 1);
    assert.ok(prepared);
    assert.deepEqual(diagnostics(prepared.output), diagnostics(first.out));
  });

  await context.test('exit 0 with skipped Workers stays local', async () => {
    fixture(root, 'mixed-base', 'monorepo_python_worker/base');
    fixture(root, 'mixed-head', 'monorepo_python_worker/head');
    const checkouts = ['mixed-base', 'mixed-head'];
    gateway.results.length = 0;

    const first = await compare(checkouts);
    const repeat = await compare(checkouts);

    assert.equal(first.code, 0, first.err);
    assert.equal(repeat.code, 0, repeat.err);
    assert.equal(repeat.out, first.out);
    assert.deepEqual(gateway.results, [404, 404]);

    const report = JSON.parse(first.out);
    assert.equal(
      report.coverage.skipped_packages['@myorg/py-worker'],
      'no TypeScript files'
    );

    for (const coverage of [
      undefined,
      { forward: 'disabled', skipped_packages: {} },
      { forward: 'callsites', skipped_packages: [] },
    ]) {
      const output = Buffer.from(JSON.stringify({ ...report, coverage }));
      assert.equal(status(output), null);
    }

    report.coverage.skipped_packages = {};
    assert.equal(status(Buffer.from(JSON.stringify(report))), 0);

    delete report.summary.forwards_compat_impacts_count;
    assert.equal(status(Buffer.from(JSON.stringify(report))), null);
  });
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

  const executable = join(root, 'tenet');
  const key = () => identity(executable, input, repository);

  writeFileSync(executable, 'version 1', {
    mode: 0o755,
  });

  const first = key();
  assert.ok(first);

  writeFileSync(executable, 'version 2');
  const original = key();
  assert.ok(original);
  assert.notEqual(original, first);

  const other = join(root, 'other');
  const nested = join(other, 'nested');
  mkdirSync(nested, { recursive: true });
  fixture(other, 'head', 'method_removed/base');
  symlinkSync(nested, join(root, 'link'), 'dir');

  const ambiguous = { ...input, head: `${root}/link/../head` };

  assert.equal(identity(executable, ambiguous, repository), null);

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

  const tsconfig = join(base, 'tsconfig.json');
  const paths = { '@shared/*': ['shared/*'] };

  for (const baseUrl of ['.', '..']) {
    const config = {
      compilerOptions: { baseUrl, paths },
    };

    writeFileSync(tsconfig, JSON.stringify(config));
    commit(base);
    assert.equal(key() !== null, baseUrl === '.', baseUrl);
  }

  writeFileSync(tsconfig, '{"extends":"../ambient.json"}');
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
