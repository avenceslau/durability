import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import {
  base,
  changed,
  compare,
  entry,
  put,
  revision,
  url,
  worker,
} from './fixture.mjs';

after(() => worker.dispose());

const invalid = revision(';');
const missing = { ...base, files: base.files.slice(0, -1) };

function runNativeOracle(head, baseline = base) {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-'));
  try {
    for (const [side, revision] of Object.entries({ base: baseline, head })) {
      for (const [path, body] of revision.files) {
        const file = join(dir, side, path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, body);
      }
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
  ['additive', revision('string', `${put} clear(): void {}`), []],
  ['removed last method', revision('string', ''), ['MethodRemoved']],
  ['incompatible relative import', changed, ['ParameterTypeChanged']],
]) {
  test(`matches native: ${name}`, async () => {
    const response = await compare(head);
    const report = await response.json();
    const cli = runNativeOracle(head);
    assert.equal(response.status, 200, report.error);
    assert.deepEqual(
      report.breaking_changes.map((change) => change.type),
      changes
    );
    assert.equal(cli.status, changes.length ? 1 : 0, cli.stderr);
    const { scope, coverage, ...result } = report;
    assert.equal(scope, 'explicit-rpc-signatures');
    assert.deepEqual(coverage.base, [
      { file_path: entry, name: 'Counter', methods: ['put'] },
    ]);
    assert.deepEqual(result, JSON.parse(cli.stdout));
    for (const change of result.breaking_changes) {
      assert.equal(
        change.location.line,
        change.type === 'MethodRemoved' ? 3 : 4
      );
    }
  });
}

function workspace(type, usesPayloadAlias = false) {
  const store = revision(
    'string',
    'async list(filter?: string): Promise<Value[]> { throw Error(); }'
  );
  const model = `import type { Field } from './fields';
export interface ${usesPayloadAlias ? 'Item' : 'Payload'} { readonly id: Field; label?: string }
${usesPayloadAlias ? 'export type Payload = Item;' : ''}`;
  return {
    entrypoints: ['services/store/index.ts', 'services/search.ts'],
    files: [
      ...store.files.slice(0, -1),
      ['shared/model.ts', model],
      ['services/store/index.ts', `export { Counter } from './api';`],
      [
        'services/search.ts',
        `import { WorkerEntrypoint } from 'cloudflare:workers';
export class Search extends WorkerEntrypoint { find(ids: number[]): string { return 'ok'; } }`,
      ],
      ['shared/fields.ts', `export type Field = ${type};`],
    ],
  };
}

test('follows RPC re-exports, interfaces and nested array returns across roots', async () => {
  const before = workspace('string');
  const after = workspace('number');
  const response = await compare(after, before);
  const report = await response.json();
  assert.equal(response.status, 200, report.error);
  assert.equal(report.summary.classes_checked, 2);
  assert.equal(report.breaking_changes[0].type, 'ReturnTypeChanged');
  const cli = runNativeOracle(after, before);
  assert.equal(cli.status, 1, cli.stderr);
  assert.deepEqual(
    report.breaking_changes,
    JSON.parse(cli.stdout).breaking_changes
  );
});

test('keeps the defining module for an alias to an imported field interface', async () => {
  const before = workspace('string', true);
  const after = workspace('number', true);
  const response = await compare(after, before);
  const report = await response.json();
  assert.equal(response.status, 200, report.error);
  assert.match(report.breaking_changes[0].reason, /Property `id`/);
});

test('handles a static cycle and a removed class from the same entrypoint', async () => {
  const api = `${base.files[0][1]}\nexport type Key = string;`;
  const model = `import type { Key } from '../services/store/api'; export type Payload = Key;`;
  const head = {
    entrypoints: [entry],
    files: [[entry, api], base.files[1], ['shared/model.ts', model]],
  };
  const extra =
    'export class Archive extends DurableObject { close(): void {} }';
  const before = {
    ...head,
    files: head.files.with(0, [entry, `${api}\n${extra}`]),
  };
  const response = await compare(head, before);
  const report = await response.json();
  assert.equal(response.status, 200, report.error);
  assert.deepEqual(report.breaking_changes, [
    {
      type: 'ClassRemoved',
      class_name: 'Archive',
      file_path: entry,
    },
  ]);
});

test('links removed parameters to the surviving method after a file move', async () => {
  const head = {
    entrypoints: [entry],
    files: [
      [entry, `export { Counter } from './counter';`],
      [
        'services/store/counter.ts',
        `import { DurableObject } from 'cloudflare:workers';
export class Counter extends DurableObject {
  put(): void {}
}`,
      ],
    ],
  };
  const response = await compare(head);
  const report = await response.json();
  assert.equal(response.status, 200, report.error);
  const [change] = report.breaking_changes;
  assert.equal(change.type, 'ParameterRemoved');
  assert.equal(change.file_path, 'services/store/counter.ts');
  assert.deepEqual(change.location, { line: 3, column: 3 });
});

test('rejects readonly array widening instead of reporting a false break', async () => {
  const response = await compare(
    revision('ReadonlyArray<string>'),
    revision("ReadonlyArray<'a'>")
  );
  assert.equal(response.status, 422);
  assert.match((await response.json()).error, /ReadonlyArray/);
});

test('rejects a changed exposing root even with unchanged declaration files', async () => {
  const moved = {
    entrypoints: ['new-entry.ts'],
    files: [
      ...base.files,
      ['new-entry.ts', `export { Counter } from './services/store/api';`],
    ],
  };
  const response = await compare(moved);
  assert.equal(response.status, 422);
  assert.match((await response.json()).error, /Changed RPC entrypoint/);
});

test('rejects invalid TypeScript like native', async () => {
  const response = await compare(invalid);
  const cli = runNativeOracle(invalid);
  assert.equal(response.status, 422);
  assert.match((await response.json()).error, /head: .*shared\/model.ts/);
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /Failed to parse TypeScript/);
});

test('rejects a missing dependency even if native returns clean', async () => {
  const response = await compare(missing);
  const cli = runNativeOracle(missing);
  assert.equal(response.status, 422);
  assert.match((await response.json()).error, /Missing import/);
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout).breaking_changes, []);
});

test('fails closed outside the source and request subset', async () => {
  const replace = (index, text) => ({
    ...base,
    files: base.files.with(index, [base.files[index][0], text]),
  });
  const source = base.files[0][1];
  const unused = Array.from({ length: 254 }, (_, index) => [
    `unused/${index}.ts`,
    '',
  ]);
  const invalidMethod = /Expected unique public instance methods/;
  const invalidDeclaration = /Expected a non-generic type alias/;
  const unsupported = [
    [replace(0, ''), /Entrypoint exports no RPC classes/],
    [
      replace(0, `/// <reference path="./missing.ts" />\n${source}`),
      /Only static ESM imports/,
    ],
    [
      replace(0, source.replace('../../shared', '../../../shared')),
      /Path escapes the revision/,
    ],
    [
      replace(0, source.replace('../../shared', 'external')),
      /Expected a relative import: external/,
    ],
    [replace(0, source.replace('Input', 'Absent')), /Missing symbol: Absent/],
    [
      replace(0, `type Unused = Unknown;\n${source}`),
      /Unresolved type: Unknown/,
    ],
    [
      replace(0, source.replace('export class', 'class')),
      /Entrypoint exports no RPC classes/,
    ],
    [
      replace(0, source.replace('export class', 'export default class')),
      /Expected a named import, declaration or named export/,
    ],
    [
      replace(0, `${source}\nexport class Counter extends DurableObject {}`),
      /Identifier `Counter` has already been declared/,
    ],
    [
      replace(1, `export type { Input } from './index';`),
      /Cyclic or too deep re-export/,
    ],
    [replace(2, 'export type Wrong = string;'), /Missing symbol: Payload/],
    [
      replace(2, 'export type Payload = Payload[];'),
      /Recursive type or type expansion limit/,
    ],
    [
      replace(2, 'export type Payload = { [name: string]: number };'),
      invalidDeclaration,
    ],
    [
      { ...base, files: [...base.files, ['shared.ts', '']] },
      /Ambiguous import/,
    ],
    [
      { ...base, files: [...base.files, ['../x.ts', '']] },
      /Path escapes the revision/,
    ],
    [
      { ...base, files: [...base.files, ['services/./store/api.ts', '']] },
      /Duplicate file: services\/store\/api.ts/,
    ],
    [
      { ...base, files: [...base.files, base.files[1]] },
      /Duplicate file: shared\/index.ts/,
    ],
    [{ ...base, entrypoints: [] }, /Expected at least one entrypoint/],
    [{ ...base, entrypoints: [entry, entry] }, /Duplicate entrypoint/],
    [{ ...base, entrypoints: ['other.ts'] }, /Missing file: other.ts/],
    [{ ...base, files: [...base.files, ...unused] }, /More than 256 files/],
    [{ ...base, extra: true }, /unknown field `extra`/],
    [[base.files, base.entrypoints], /Expected base and head revisions/],
    [revision('Missing'), /shared\/model.ts: Unresolved type: Missing/],
    [
      revision('string', 'put(value: Missing): void {}'),
      /api.ts: Unresolved type: Missing/,
    ],
    [revision('string', 'put(value: unique Value): void {}'), invalidMethod],
    [revision('string', 'put(value): void {}'), invalidMethod],
    [
      revision('string', 'put(value: Value, value: string): void {}'),
      /Identifier `value` has already been declared/,
    ],
    [revision('string', `private ${put}`), invalidMethod],
    [
      revision('string', `${put} ${put}`),
      /Identifier `put` has already been declared/,
    ],
    [revision('string', 'put() { return 1; }'), invalidMethod],
    [
      revision('string', `put(): void { import('./other'); }`),
      /Only static ESM imports/,
    ],
    [revision('Promise<string, number>'), invalidDeclaration],
    [revision('any'), invalidDeclaration],
    [revision('number | boolean'), invalidDeclaration],
    [revision('string', 'put(): string | number { return 1; }'), invalidMethod],
    [
      revision('string', 'async put(): string { throw Error(); }'),
      invalidMethod,
    ],
    [
      revision('string', 'put(a?: string, b: string): void {}'),
      /required parameter cannot follow an optional parameter/,
    ],
  ];
  const valid = JSON.stringify(base);
  const bodies = [
    ['{', /EOF while parsing an object/],
    [
      `{"base":${valid},"base":${valid},"head":${valid}}`,
      /duplicate field `base`/,
    ],
    [JSON.stringify({ base: missing, head: base }), /base: .*Missing import/],
    ...unsupported.map(([head, diagnostic]) => [
      JSON.stringify({ base, head }),
      diagnostic,
    ]),
  ];
  for (const [body, diagnostic] of bodies) {
    const response = await worker.dispatchFetch(url, { method: 'POST', body });
    assert.equal(response.status, 422, body);
    assert.match((await response.json()).error, diagnostic);
  }
  const oversized = await compare(revision(' '.repeat(128 * 1024)));
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).error, 'Comparison too large');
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
  assert.match(incomplete.error, /head: .*Missing import/);
  assert.deepEqual(clean.breaking_changes, []);
});

function upload(project, head) {
  return project.fetch(url, {
    method: 'PUT',
    body: JSON.stringify({ base, head }),
  });
}

test('persists immutable files across DO requests without sharing projects or revisions', async () => {
  const projects = await worker.getDurableObjectNamespace('PROJECTS');
  const [first, second, third] = Array.from({ length: 3 }, () =>
    projects.get(projects.newUniqueId())
  );
  const uploads = await Promise.all([
    upload(first, changed),
    upload(second, base),
    upload(third, missing),
  ]);
  assert.deepEqual(
    uploads.map((response) => response.status),
    [204, 204, 422]
  );
  assert.equal((await upload(first, base)).status, 409);
  const stored = await first.fetch(url);
  const direct = await compare(changed);
  const unchanged = await second.fetch(url);
  assert.deepEqual(await stored.json(), await direct.json());
  assert.deepEqual((await unchanged.json()).breaking_changes, []);
  const badEncoding = await third.fetch(url, {
    method: 'PUT',
    body: new Uint8Array([0xff]),
  });
  assert.equal(badEncoding.status, 422);
  assert.equal((await third.fetch(url)).status, 422);
});
