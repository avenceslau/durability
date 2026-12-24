import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { affectedAreas, onlyAddsUnrelatedScripts } from './select.ts';

const root = mkdtempSync(join(tmpdir(), 'spec-areas-'));
const specs = 'packages/durability/specs';
const src = 'packages/durability/src';
const areas = ['fanout', 'operations', 'retries'];

afterAll(() => rmSync(root, { recursive: true, force: true }));

const manifest = 'packages/durability/package.json';

const before = {
  name: 'durability',
  version: '1.0.0',
  exports: { './utils': './src/utils.ts' },
  publishConfig: { exports: { './utils': { import: './dist/utils.js' } } },
};

const files = {
  [manifest]: JSON.stringify({
    ...before,
    exports: {
      ...before.exports,
      './helper': './src/helper.ts',
      './clock': './src/clock.ts',
    },
  }),
  [`${specs}/check.ts`]: "import '../src/checker.js'",
  [`${specs}/select.ts`]: '',
  [`${specs}/fanout/batch.tla.ts`]: '',
  [`${specs}/operations/memo.tla.ts`]: '',
  [`${specs}/retries/exponential.tla.ts`]: "import 'durability/helper'",
  [`${src}/helper.ts`]: '',
  [`${src}/checker.ts`]: '',
  [`${src}/utils.ts`]: '',
  [`${src}/fanout/index.ts`]:
    "import '../scheduler/index.js'; import '@durability/storage'",
  'packages/storage/package.json': '{"exports":"./src/index.ts"}',
  'packages/storage/src/index.ts': '',
  [`${src}/operations/index.ts`]: "import '../scheduler/index.js'",
  [`${src}/alarms/index.ts`]: '',
  [`${src}/memoize/index.ts`]: '',
  [`${src}/scheduler/index.ts`]: "export * from '../timer.js'",
  [`${src}/timer.ts`]:
    "import './scheduler/index.js'; import 'durability/clock'",
  [`${src}/clock.ts`]: '',
};

for (const [file, contents] of Object.entries(files)) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

const scope = join(root, 'node_modules/@durability');

mkdirSync(scope, { recursive: true });

symlinkSync(join(root, 'packages/storage'), join(scope, 'storage'), 'junction');

test.each([
  [`${src}/fanout/index.ts`, ['fanout']],
  ['packages/storage/src/index.ts', ['fanout']],
  ['packages/storage/package.json', ['fanout']],
  [`${src}/timer.ts`, ['fanout', 'operations']],
  [`${src}/alarms/index.ts`, ['operations']],
  [`${src}/memoize/index.ts`, ['operations']],
  [`${src}/utils.ts`, ['retries']],
  [`${src}/helper.ts`, ['retries']],
  [`${specs}/operations/memo.tla.ts`, ['operations']],
  [`${specs}/check.ts`, areas],
  [`${src}/checker.ts`, areas],
  ['pnpm-lock.yaml', areas],
  [manifest, areas],
  [`${specs}/removed/last.tla.ts`, areas],
  ['docs/README.md', []],
  ['examples/worker.ts', []],
  ['packages/lint/src/index.ts', []],
  [`${src}/fanout/index.test.ts`, []],
  [`${specs}/select.test.ts`, []],
])('selects affected areas for %s', (file, expected) => {
  expect(affectedAreas([file], root)).toEqual(expected);
});

test('selects workspace package consumers through a symlinked root', () => {
  const linkedRoot = join(root, 'linked-root');
  symlinkSync(root, linkedRoot, 'junction');

  expect(affectedAreas(['packages/storage/src/index.ts'], linkedRoot)).toEqual([
    'fanout',
  ]);
});

const rootManifest = { scripts: { spec: 'node check.ts' } };

test.each([
  ['preview:local', true],
  ['spec', false],
  ['prespec', false],
  ['postinstall', false],
  ['prepare', false],
  ['pnpm:devPreinstall', false],
  ['prebuild', false],
])('classifies root script changes for %s', (name, unrelated) => {
  const after = {
    scripts: { ...rootManifest.scripts, [name]: 'node task.ts' },
  };

  expect(onlyAddsUnrelatedScripts(rootManifest, after)).toBe(unrelated);
});

test('does not hide dependency changes alongside new root scripts', () => {
  const after = {
    scripts: { ...rootManifest.scripts, preview: 'node preview.ts' },
    devDependencies: { typescript: '6.0.3' },
  };

  expect(onlyAddsUnrelatedScripts(rootManifest, after)).toBe(false);
});

test('ignores version bumps and unused exact subpaths in both export maps', () => {
  const after = {
    ...before,
    version: '1.1.0',
    exports: { ...before.exports, './extra': './src/extra.ts' },
    publishConfig: {
      exports: {
        ...before.publishConfig.exports,
        './extra': { import: './dist/extra.js' },
      },
    },
  };

  expect(affectedAreas([manifest], root, [before, after])).toEqual([]);
});

test.each([
  ['helper', ['retries']],
  ['clock', ['fanout', 'operations']],
])('selects consumers of a new durability/%s export', (name, expected) => {
  const after = {
    ...before,
    exports: { ...before.exports, [`./${name}`]: `./src/${name}.ts` },
  };

  expect(affectedAreas([manifest], root, [before, after])).toEqual(expected);
});

test.each([
  { ...before, dependencies: { library: '2' } },
  { ...before, exports: { './utils': './src/replacement.ts' } },
  { ...before, exports: { ...before.exports, './*': './src/*.ts' } },
  { ...before, exports: {} },
])('keeps conservative coverage for other manifest changes: %j', (after) => {
  expect(affectedAreas([manifest], root, [before, after])).toEqual(areas);
});

test('includes both owners when a file moves between areas', () => {
  const paths = [`${src}/fanout/old.ts`, `${src}/operations/new.ts`];
  expect(affectedAreas(paths, root)).toEqual(['fanout', 'operations']);
});
