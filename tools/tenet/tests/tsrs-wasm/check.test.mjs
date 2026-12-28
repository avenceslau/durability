import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

const base = {
  'index.ts': `import { DurableObject } from 'cloudflare:workers';
import { load } from './data';
export class Counter extends DurableObject {
  async read() { return load(); }
}`,
  'data.ts': `export function load() { return 'ready'; }`,
  'workers.d.ts': `declare module 'cloudflare:workers' { export class DurableObject {} }`,
};

const head = { ...base, 'data.ts': 'export function load() { return 42; }' };

const caller = `import type { Counter } from './index';
declare const counter: Counter;
const value: Promise<string> = counter.read();`;

function nativeChange(root) {
  for (const [name, files] of Object.entries({ base, head })) {
    mkdirSync(join(root, name));

    for (const [path, source] of Object.entries(files)) {
      writeFileSync(join(root, name, path), source);
    }
  }

  const comparison = spawnSync(
    process.argv[2],
    ['--base', 'base', '--head', 'head', '--format', 'json'],
    {
      cwd: root,
      encoding: 'utf8',
    }
  );

  assert.ifError(comparison.error);
  assert.equal(comparison.status, 1, comparison.stderr);

  const { breaking_changes: changes } = JSON.parse(comparison.stdout);

  assert.equal(changes.length, 1);
  assert.equal(changes[0].type, 'ReturnTypeChanged');
  assert.equal(changes[0].class_name, 'Counter');
  assert.equal(changes[0].method_name, 'read');
  assert.equal(changes[0].old_type, 'Promise<string>');
  assert.equal(changes[0].new_type, 'Promise<number>');

  return changes[0];
}

test('tsrs in workerd infers the same imported RPC return types as native Tenet', async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'tenet-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const change = nativeChange(root);

  const bundle = await build({
    entryPoints: ['check.ts'],
    bundle: true,
    external: ['*.wasm'],
    format: 'esm',
    minify: true,
    write: false,
  });

  const script = bundle.outputFiles[0].text;

  const checker = readFileSync(
    'upstream/target/wasm32-wasip1/release/tsrs_wasm.wasm'
  );

  for (const [name, contents] of Object.entries({ script, checker })) {
    context.diagnostic(
      `${name}: ${Buffer.byteLength(contents)} bytes, ${gzipSync(contents, { level: 9 }).length} gzip`
    );
  }

  const imports = WebAssembly.Module.imports(new WebAssembly.Module(checker));
  assert.deepEqual([...new Set(imports.map((entry) => entry.module))].sort(), [
    'tsrs_host',
    'wasi_snapshot_preview1',
  ]);
  assert.ok(!imports.some((entry) => entry.name === 'thread-spawn'));

  const worker = new Miniflare({
    modules: [
      {
        type: 'ESModule',
        path: 'check.js',
        contents: script,
      },
      {
        type: 'CompiledWasm',
        path: 'checker.wasm',
        contents: checker,
      },
    ],
    compatibilityDate: '2026-06-30',
    bindings: {
      fixtures: {
        base,
        head,
        compatible: { ...base, 'caller.ts': caller },
        incompatible: { ...head, 'caller.ts': caller },
        missing: {
          'index.ts': base['index.ts'],
          'workers.d.ts': base['workers.d.ts'],
        },
        malformed: { ...base, 'data.ts': 'export const load = (' },
      },
    },
  });

  context.after(() => worker.dispose());
  await worker.ready;

  async function check(name, expectedStatus) {
    const response = await worker.dispatchFetch(`http://localhost/${name}`);
    const text = await response.text();
    assert.equal(response.status, expectedStatus, text);

    return JSON.parse(text);
  }

  async function expectReturnType(name, type) {
    const start = performance.now();
    const { declaration, memoryBytes } = await check(name, 200);

    assert.ok(declaration.includes(`read(): ${type};`), declaration);
    context.diagnostic(
      `${name}: ${memoryBytes} bytes linear memory, ${performance.now() - start} ms`
    );
  }

  async function expectDiagnostic(name, code, fileName) {
    const failure = await check(name, 422);

    assert.equal(failure.exitCode, 1);
    assert.equal(failure.diagnostics[0].code, code);
    assert.equal(failure.diagnostics[0].fileName, fileName);
    assert.ok(!('declaration' in failure));
  }

  await expectReturnType('base', change.old_type);
  await expectReturnType('head', change.new_type);
  await expectReturnType('compatible', change.old_type);
  await expectDiagnostic('incompatible', 2322, '/caller.ts');
  await expectDiagnostic('missing', 2307, '/index.ts');
  await expectDiagnostic('malformed', 1109, '/data.ts');
  assert.equal(
    (await worker.dispatchFetch('http://localhost/unknown')).status,
    404
  );

  const elapsed = [];
  const samples = 30;

  for (let i = 0; i < samples; i++) {
    const start = performance.now();

    // oxlint-disable-next-line no-await-in-loop -- Measure latency without queueing behind other checks.
    await check('base', 200);
    elapsed.push(performance.now() - start);
  }

  elapsed.sort((a, b) => a - b);
  const middle = samples / 2;
  const median = (elapsed[middle - 1] + elapsed[middle]) / 2;
  const p95 = elapsed[Math.ceil(samples * 0.95) - 1];
  context.diagnostic(`warm ms: median ${median}, p95 ${p95}`);
});
