import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

const wasm = readFileSync(
  'target/wasm32-unknown-unknown/release/tenet_worker.wasm'
);

const { outputFiles } = await build({
  entryPoints: ['src/worker.ts'],
  format: 'esm',
  bundle: true,
  minify: true,
  write: false,
  alias: {
    'node:fs/promises': 'worker-fs-mount/fs',
    'node:fs': 'worker-fs-mount/fs-sync',
    // The packages import bare fs for unmounted paths; workerd needs the prefix.
    fs: 'node:fs',
  },
  external: ['cloudflare:workers', 'node:*', '*.wasm'],
});

const script = outputFiles[0].text;

const worker = new Miniflare({
  compatibilityDate: '2026-06-30',
  compatibilityFlags: ['nodejs_compat'],
  modules: [
    { type: 'ESModule', path: 'worker.mjs', contents: script },
    { type: 'CompiledWasm', path: 'tenet_worker.wasm', contents: wasm },
  ],
  durableObjects: { PROJECTS: { className: 'Workspace', useSQLite: true } },
});

after(() => worker.dispose());

const put = 'put(value: Value): void {}';
const clear = 'clear(): void {}';

function revision(type, methods = put) {
  return {
    'index.ts': `import { DurableObject } from 'cloudflare:workers';
      import type { Value } from './types';
      export class Counter extends DurableObject { ${methods} }`,
    'types.ts': `export type Value = ${type};`,
  };
}

const base = revision('string');
const changed = revision('number');

const invalid = {
  ...base,
  'index.ts': 'export class Counter extends DurableObject {',
};

const missing = { 'index.ts': base['index.ts'] };
const url = 'http://localhost/compare';

function compare(head) {
  return worker.dispatchFetch(url, {
    method: 'POST',
    body: JSON.stringify({ base, head }),
  });
}

function fixtureFiles(head) {
  return Object.entries({ base, head }).flatMap(([side, files]) =>
    Object.entries(files).map(([name, body]) => [`${side}/${name}`, body])
  );
}

function runNativeOracle(head) {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-'));

  try {
    mkdirSync(join(dir, 'base'));
    mkdirSync(join(dir, 'head'));

    for (const [path, body] of fixtureFiles(head)) {
      writeFileSync(join(dir, path), body);
    }

    const cli = spawnSync(
      '../target/debug/tenet',
      [
        '--base',
        join(dir, 'base'),
        '--head',
        join(dir, 'head'),
        '--format',
        'json',
      ],
      { encoding: 'utf8' }
    );

    assert.ifError(cli.error);

    return cli;
  } finally {
    rmSync(dir, { recursive: true });
  }
}

for (const [name, head, changes] of [
  ['unchanged', base, []],
  ['additive', revision('string', `${put} ${clear}`), []],
  ['removed last method', revision('string', ''), ['MethodRemoved']],
  ['incompatible relative import', changed, ['ParameterTypeChanged']],
]) {
  test(`matches native: ${name}`, async () => {
    const response = await compare(head);
    const report = await response.json();
    const cli = runNativeOracle(head);

    assert.equal(response.status, 200);
    assert.deepEqual(
      report.breaking_changes.map((change) => change.type),
      changes
    );
    assert.equal(cli.status, changes.length ? 1 : 0, cli.stderr);
    const expected = JSON.parse(cli.stdout);

    for (const change of expected.breaking_changes) {
      delete change.location;
    }

    assert.deepEqual(report, expected);
  });
}

test('rejects invalid TypeScript like native', async () => {
  const response = await compare(invalid);
  const cli = runNativeOracle(invalid);

  assert.equal(response.status, 422);
  assert.ok((await response.json()).error);
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /Failed to parse TypeScript/);
});

test('rejects a missing dependency even if native returns clean', async (context) => {
  const response = await compare(missing);
  const cli = runNativeOracle(missing);

  assert.equal(response.status, 422);
  assert.ok((await response.json()).error);
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout).breaking_changes, []);
  context.diagnostic(
    `Missing import: CLI exit ${cli.status}, Worker ${response.status}`
  );
});

test('fails closed outside the source and request subset', async () => {
  const unsupported = [
    { ...base, 'index.ts': '' },
    {
      ...base,
      'index.ts': `/// <reference path="./missing.ts" />\n${base['index.ts']}`,
    },
    { ...base, 'types.ts': 'export type Wrong = string;' },
    { ...base, 'types.ts': 'export type Value = ;' },
    { ...base, 'index.ts': base['index.ts'].replace('./types', '../types') },
    { ...base, 'wrangler.ts': 'throw Error()' },
    Object.values(base),
    revision('Missing'),
    revision('string', 'put(value: Missing): void {}'),
    revision('string', 'put(value: unique Value): void {}'),
    revision('string', 'put(value): void {}'),
    revision('string', 'put(value: Value, value: string): void {}'),
    revision('string', `private ${put}`),
    revision('string', `${put} ${put}`),
    revision('string', 'put(): void { throw Error(); }'),
  ];

  const valid = JSON.stringify(base);

  const bodies = [
    '{',
    `{"base":{},"base":${valid},"head":${valid}}`,
    JSON.stringify({ base: missing, head: base }),
    ...unsupported.map((head) => JSON.stringify({ base, head })),
  ];

  await Promise.all(
    bodies.map(async (body) => {
      const response = await worker.dispatchFetch(url, {
        method: 'POST',
        body,
      });

      assert.equal(response.status, 422, body);
      assert.ok((await response.json()).error);
    })
  );

  const oversized = await compare({ ...base, 'types.ts': ' '.repeat(16384) });
  assert.equal(oversized.status, 413);
});

test('isolates concurrent requests using the same filenames', async () => {
  const responses = await Promise.all([
    compare(changed),
    compare(missing),
    compare(base),
  ]);

  assert.deepEqual(
    responses.map((response) => response.status),
    [200, 422, 200]
  );

  const [breaking, incomplete, clean] = await Promise.all(
    responses.map((response) => response.json())
  );

  assert.equal(breaking.breaking_changes[0].type, 'ParameterTypeChanged');
  assert.ok(incomplete.error);
  assert.deepEqual(clean.breaking_changes, []);
});

async function store(projects, head) {
  const project = projects.get(projects.newUniqueId());

  const uploads = fixtureFiles(head).map(async ([path, body]) => {
    const response = await project.fetch(`http://localhost/${path}`, {
      method: 'PUT',
      body,
    });

    assert.equal(response.status, 204, await response.text());
  });

  await Promise.all(uploads);

  return project;
}

test('persists immutable files across DO requests without sharing projects or revisions', async () => {
  const projects = await worker.getDurableObjectNamespace('PROJECTS');

  const [first, second, third] = await Promise.all([
    store(projects, changed),
    store(projects, base),
    store(projects, missing),
  ]);

  const overwrite = await first.fetch('http://localhost/head/types.ts', {
    method: 'PUT',
    body: base['types.ts'],
  });

  assert.equal(overwrite.status, 409);
  const stored = await first.fetch(url);
  const direct = await compare(changed);
  const unchanged = await second.fetch(url);

  assert.deepEqual(await stored.json(), await direct.json());
  assert.deepEqual((await unchanged.json()).breaking_changes, []);

  const badEncoding = await third.fetch('http://localhost/head/types.ts', {
    method: 'PUT',
    body: new Uint8Array([0xff]),
  });

  assert.equal(badEncoding.status, 422);
  assert.equal((await third.fetch(url)).status, 422);
});

test('measures warm local round trips and module sizes', async (context) => {
  const warmup = await compare(changed);
  const memory = warmup.headers.get('x-wasm-memory-bytes');
  await warmup.arrayBuffer();

  const samples = await Array.fromAsync({ length: 30 }, async () => {
    const start = performance.now();
    const response = await compare(changed);
    await response.arrayBuffer();
    assert.equal(response.status, 200);

    return performance.now() - start;
  });

  samples.sort((a, b) => a - b);
  const median = (samples[14] + samples[15]) / 2;
  context.diagnostic(
    `Wasm ${wasm.length} B (${gzipSync(wasm).length} gzip), JS ${Buffer.byteLength(script)} B (${gzipSync(script).length} gzip), linear memory ${memory} B`
  );
  context.diagnostic(
    `30 warm dispatches: median ${median.toFixed(2)} ms, p95 ${samples[28].toFixed(2)} ms`
  );
});
