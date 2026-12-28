import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  fixture,
  url,
  repository,
  head as tip,
  base as parent,
} from '../../../github/fixture.mjs';
import { runNativeOracle } from '../../native.mjs';
import { workerd } from '../../workerd.mjs';

const api = 'workers/api/src/index.ts';
const shared = 'packages/shared/value.ts';
const base = {
  'pnpm-workspace.yaml': "packages: ['workers/*', 'packages/*']",
  'packages/shared/package.json': '{"name":"shared"}',
  [shared]: 'export type Value = string;',
  'workers/api/package.json': '{"name":"api"}',
  'workers/api/wrangler.json': '{"name":"api","main":"src/index.ts"}',
  [api]: `import { WorkerEntrypoint } from 'cloudflare:workers';
import type { Value } from '../../../packages/shared/value';
export class Api extends WorkerEntrypoint {
  put(value: Value): void {}
}`,
  'workers/gateway/package.json': '{"name":"gateway"}',
  'workers/gateway/wrangler.json': JSON.stringify({
    name: 'gateway',
    main: 'index.ts',
    services: [{ binding: 'API', service: 'api', entrypoint: 'Api' }],
  }),
  'workers/gateway/index.ts': `import { WorkerEntrypoint } from 'cloudflare:workers';
export class Gateway extends WorkerEntrypoint {
  ping(): void {}
}`,
};
const changed = { ...base, [shared]: 'export type Value = number;' };
const removed = { ...base, [api]: base[api].replace('put(', 'save(') };

function local(context, github) {
  const worker = workerd(async (request) => {
    assert.equal(request.method, 'GET');
    assert.ok(
      ['https://api.github.com', 'https://raw.githubusercontent.com'].includes(
        new URL(request.url).origin
      )
    );
    assert.equal(request.headers.get('authorization'), null);
    return github.fetcher(request.url, {
      headers: Object.fromEntries(request.headers),
    });
  });
  context.after(() => worker.dispose());
  return async (input = { url }, status = 200) => {
    await worker.ready;
    const start = performance.now();
    const response = await worker.dispatchFetch('http://localhost/github', {
      method: 'POST',
      headers: { authorization: 'Bearer do-not-forward' },
      body: typeof input === 'string' ? input : JSON.stringify(input),
    });
    const report = await response.json();
    assert.equal(response.status, status, JSON.stringify(report));
    if (report.usage) {
      context.diagnostic(
        `${Math.round(performance.now() - start)} ms ${JSON.stringify(report.usage)}`
      );
    }
    return report;
  };
}

for (const [label, head] of [
  ['unchanged', base],
  ['removed method', removed],
  ['changed shared alias', changed],
]) {
  test(`repository URL vs native: ${label}`, async (context) => {
    const github = fixture({ ...head, 'unused.ts': 'throw Error()' }, base);
    const report = await local(context, github)();
    const cli = runNativeOracle(Object.entries(base), Object.entries(head));
    assert.equal(cli.status, head === base ? 0 : 1, cli.stderr || cli.stdout);
    const expected = JSON.parse(cli.stdout);
    assert.equal(
      report.status,
      head === base ? 'no_breaking_changes' : 'breaking',
      JSON.stringify(report)
    );
    assert.equal(report.head.sha, tip);
    assert.equal(report.base.sha, parent);
    assert.match(report.base.reason, /First parent/);
    assert.equal(
      report.head.workersAnalyzed,
      expected.summary.packages_analyzed
    );
    assert.equal(report.head.methodsDiscovered, 2);
    assert.equal(report.head.methodsAnalyzed, 2);
    assert.equal(report.head.workers[0].packageRoot, 'workers/api');
    assert.equal(report.head.workers[1].services[0].binding, 'API');
    assert.equal(report.usage.requests, github.requests.length);
    assert.equal(github.requests.length, head === base ? 8 : 9);
    const changes = expected.packages.flatMap((pkg) => pkg.breaking_changes);
    assert.equal(report.findings.length, changes.length);
    for (const [index, change] of changes.entries()) {
      const { package_name, ...rest } = change;
      assert.equal(package_name, 'api');
      context.diagnostic(JSON.stringify(report.findings[index]));
      assert.deepEqual(report.findings[index], {
        ...rest,
        config: 'workers/api/wrangler.json',
        file_path: api,
        url: `${url}/blob/${tip}/${api}#L${change.location.line}`,
      });
    }
  });
}

test('PR merge base and fork links; simultaneous override stays isolated', async (context) => {
  const github = fixture(changed, base);
  const fork = 'contributor/workers';
  const advanced = 'c'.repeat(40);
  github.addTree(fork, tip, changed);
  github.addPull(7, {
    head: { sha: tip, repo: { full_name: fork } },
    base: { sha: advanced },
  });
  github.routes.set(`${repository}/commits?per_page=1&sha=release`, [
    { sha: parent, parents: [] },
  ]);
  const run = local(context, github);
  const [pr, override] = await Promise.all([
    run({ url: `${url}/pull/7` }),
    run({ url, base: 'release', head: 'release' }),
  ]);
  assert.equal(pr.status, 'breaking');
  assert.match(pr.base.reason, /Merge base/);
  assert.equal(pr.base.sha, parent);
  assert.equal(
    pr.findings[0].url,
    `https://github.com/${fork}/blob/${tip}/${api}#L4`
  );
  assert.equal(override.status, 'no_breaking_changes');
  assert.equal(override.head.sha, parent);
});

test('typed DO constructor and default fetch handler leave the RPC method exposed', async (context) => {
  const files = {
    'wrangler.json': '{"main":"index.ts"}',
    'index.ts': `import { DurableObject } from 'cloudflare:workers';
export class Greeter extends DurableObject<Env> {
  #greeting = 'hello';
  constructor(ctx: DurableObjectState, env: Env) { super(ctx, env); }
  async greet(name: string): Promise<string> { return this.#greeting + name; }
}
export default { fetch() { throw Error('never run'); } } satisfies ExportedHandler<Env>;`,
  };
  const run = local(context, fixture(files, files));
  const cold = await run();
  const warm = await run();
  assert.equal(cold.status, 'no_breaking_changes');
  assert.deepEqual(cold.head.workers[0].analyzed[0].methods, ['greet']);
  assert.deepEqual(warm.head, cold.head);
  assert.equal(cold.usage.requests, 5);
  assert.equal(warm.usage.requests, 3);
});

test('JavaScript barrels resolve typed classes without executing handlers', async (context) => {
  const files = {
    'wrangler.toml': 'main = "main.mjs"',
    'main.mjs': `export { Cart } from './cart.js'; export default { fetch() { throw Error(); } };`,
    'cart.ts': `import { DurableObject } from 'cloudflare:workers';
export class Cart extends DurableObject { reset(): void {} }`,
  };
  const report = await local(context, fixture(files, files))();
  assert.equal(report.status, 'no_breaking_changes');
  assert.equal(report.head.methodsAnalyzed, 1);
});

test('bound plain JS classes are inventory, not explicit signatures', async (context) => {
  const files = {
    'wrangler.toml': `main = 'main.mjs'
[[durable_objects.bindings]]
name = 'ROOMS'
class_name = 'ChatRoom'`,
    'main.mjs': `import page from './page.html';
export class ChatRoom { constructor() {} fetch() { return page; } }
export class Helper { other() {} }`,
  };
  const report = await local(context, fixture(files, files))();
  assert.equal(report.status, 'incomplete');
  assert.equal(report.head.methodsDiscovered, 1);
  assert.equal(report.head.methodsAnalyzed, 0);
  assert.match(report.head.workers[0].gaps[0], /no explicit signatures/);
});

test('relative imports check inherited module suffixes before selecting files', async (context) => {
  const head = {
    ...base,
    'workers/api/tsconfig.json': '{"extends":"../../base.json"}',
    'base.json': '{"compilerOptions":{"moduleSuffixes":[".worker",""]}}',
    'packages/shared/value.worker.ts': changed[shared],
  };
  const report = await local(context, fixture(head, base))();
  assert.equal(report.status, 'incomplete');
  assert.match(
    report.head.workers[0].gaps[0],
    /unsupported tsconfig: base.json/
  );
  assert.deepEqual(report.head.workers[0].analyzed, []);
  assert.equal(report.head.methodsAnalyzed, 1);
});

test('Wrangler tsconfig takes precedence over the nearest config', async (context) => {
  const files = {
    ...base,
    [api]: base[api].replace('../../../packages/shared/value', '@model'),
    'workers/api/wrangler.json': JSON.stringify({
      name: 'api',
      main: 'src/index.ts',
      tsconfig: './tsconfig.worker.json',
    }),
    'workers/api/src/tsconfig.json':
      '{"compilerOptions":{"paths":{"@model":["./ignored.ts"]}}}',
    'workers/api/src/ignored.ts': base[shared],
    'workers/api/tsconfig.worker.json':
      '{"compilerOptions":{"paths":{"@model":["../../packages/shared/value"]}}}',
  };
  const report = await local(
    context,
    fixture({ ...files, [shared]: changed[shared] }, files)
  )();
  assert.equal(report.status, 'breaking');
  assert.equal(report.findings[0].type, 'ParameterTypeChanged');

  const missing = { ...files };
  delete missing['workers/api/tsconfig.worker.json'];
  const partial = await local(context, fixture(missing, files))();
  assert.equal(partial.status, 'incomplete');
  assert.match(partial.head.workers[0].gaps[0], /missing Wrangler tsconfig/);
});

const workspace = {
  ...base,
  [api]: base[api].replace('../../../packages/shared/value', '@model/value'),
  'workers/api/tsconfig.json': '{"extends":"../../base.json"}',
  'base.json': `{"compilerOptions":{"baseUrl":".", "paths":{"@model/*":["workers/api/*"]},}}`,
  'workers/api/value.ts': `export type { Value } from '@example/shared/model';`,
  'workers/api/package.json': JSON.stringify({
    name: 'api',
    dependencies: { '@example/shared': 'workspace:*' },
    scripts: { prepare: 'exit 1' },
  }),
  'packages/shared/package.json': JSON.stringify({
    name: '@example/shared',
    exports: { './model': { types: './value.ts' } },
  }),
};

test('a Node export cannot hide a change to the Worker import', async (context) => {
  const files = {
    ...workspace,
    'packages/shared/package.json': JSON.stringify({
      name: '@example/shared',
      exports: { './model': { node: './node.ts', import: './value.ts' } },
    }),
    'packages/shared/node.ts': base[shared],
  };
  const head = { ...files, [shared]: changed[shared] };
  const report = await local(context, fixture(head, files))();
  assert.equal(report.status, 'incomplete');
  assert.match(report.head.workers[0].gaps[0], /Unsupported package export/);
});

test('missing paths targets fall back to baseUrl before workspace exports', async (context) => {
  const path = '@example/shared/model.ts';
  const files = {
    ...workspace,
    [api]: workspace[api].replace('@model/value', '@example/shared/model'),
    'base.json': JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { '*': ['missing/*'] } },
    }),
    [path]: base[shared],
  };
  const head = { ...files, [path]: changed[shared] };
  const report = await local(context, fixture(head, files))();
  assert.equal(report.status, 'breaking');
  assert.equal(report.findings[0].type, 'ParameterTypeChanged');
});

test('inherited paths and workspace exports resolve separately on each tree', async (context) => {
  const head = {
    ...workspace,
    'packages/shared/package.json': JSON.stringify({
      name: '@example/shared',
      exports: { './model': './changed.ts' },
    }),
    'packages/shared/changed.ts': changed[shared],
  };
  const report = await local(context, fixture(head, workspace))();
  assert.equal(
    report.status,
    'breaking',
    JSON.stringify(report.head.workers[0].gaps)
  );
  assert.equal(report.findings[0].type, 'ParameterTypeChanged');
  assert.equal(report.findings[0].url, `${url}/blob/${tip}/${api}#L4`);
});

for (const [label, files, diagnostic] of [
  ['ambiguous paths', { 'workers/api/value/index.ts': '' }, /Ambiguous/],
  ['cycle', { 'base.json': '{"extends":"./base"}' }, /Cyclic/],
  [
    'escape',
    { 'base.json': '{"compilerOptions":{"baseUrl":"../"}}' },
    /Invalid project path/,
  ],
  [
    'external dependency',
    { 'workers/api/package.json': '{}' },
    /Missing package/,
  ],
  [
    'duplicate packages',
    {
      'packages/other/package.json': workspace['packages/shared/package.json'],
    },
    /ambiguous workspace/,
  ],
  [
    'missing export',
    {
      'packages/shared/package.json':
        '{"name":"@example/shared","exports":"./value.ts"}',
    },
    /Unsupported package export/,
  ],
]) {
  test(`${label} cannot pass as a clean workspace`, async (context) => {
    const report = await local(
      context,
      fixture({ ...workspace, ...files }, workspace)
    )();
    assert.equal(report.status, 'incomplete');
    assert.match(report.head.workers[0].gaps[0], diagnostic);
    assert.equal(report.head.workers[0].analyzed.length, 0);
  });
}

test('an empty RPC baseline marks only the base partial', async (context) => {
  const empty = {
    ...base,
    [api]: base[api].replace('put(value: Value): void {}', ''),
  };
  const report = await local(context, fixture(base, empty))();
  assert.equal(report.status, 'incomplete');
  assert.equal(report.base.partial, true);
  assert.deepEqual(report.base.workers[0].gaps, ['base: No RPC methods']);
  assert.equal(report.head.partial, false);
});

test('a pair exceeding the comparison limit marks both sides partial', async (context) => {
  const padded = { ...base, [shared]: base[shared] + ' '.repeat(70 * 1024) };
  const report = await local(context, fixture(padded, padded))();
  assert.equal(report.status, 'incomplete');
  for (const side of [report.base, report.head]) {
    assert.equal(side.partial, true);
    assert.deepEqual(side.workers[0].gaps, [
      'Both revisions: Comparison too large',
    ]);
  }
});

test('no baseline inventories head without comparing it to itself', async (context) => {
  const report = await local(context, fixture(base))();
  assert.equal(report.status, 'no_baseline');
  assert.equal(report.base, null);
  assert.equal(report.head.methodsDiscovered, 2);
  assert.equal(report.head.methodsAnalyzed, 0);
});

test('no Worker configs is not a clean comparison', async (context) => {
  const report = await local(context, fixture({}, {}))();
  assert.equal(report.status, 'no_workers');
});

for (const [label, input, status] of [
  ['malformed JSON', '{', 400],
  ['invalid URL', { url: 'https://untrusted.invalid/o/r' }, 400],
  ['unexpected credentials', { url, token: 'no' }, 400],
  ['oversized body', { url: 'a'.repeat(5000) }, 413],
]) {
  test(`${label} rejected before any GitHub request`, async (context) => {
    const github = fixture(base, base);
    await local(context, github)(input, status);
    assert.equal(github.requests.length, 0);
  });
}

test('a truncated tree fails closed', async (context) => {
  const github = fixture(base, base);
  const run = local(context, github);
  github.headTree.truncated = true;
  assert.equal((await run({ url }, 422)).code, 'truncated');
});

for (const [path, content, message] of [
  ['wrangler.toml', 'name =', 'Invalid configuration'],
  [
    'wrangler.json',
    '{"services":false}',
    'invalid Wrangler configuration or bindings',
  ],
  ['wrangler.jsonc', ' '.repeat(129 * 1024), 'exceeds 128 KiB'],
]) {
  test(`${path} validation reports the config path and reason`, async (context) => {
    const report = await local(context, fixture({ [path]: content }, {}))();
    assert.equal(report.status, 'incomplete');
    assert.deepEqual(report.head.gaps, [`${path}: ${message}`]);
  });
}

test('partial findings survive executable config and missing Worker', async (context) => {
  const head = {
    ...changed,
    'cloudflare.config.ts': 'throw Error("never read")',
  };
  delete head['workers/gateway/wrangler.json'];
  const github = fixture(head, base);
  const report = await local(context, github)();
  assert.equal(report.status, 'incomplete');
  assert.equal(report.findings[0].type, 'ParameterTypeChanged');
  assert.match(report.base.workers[1].gaps[0], /missing from head/);
  assert.match(report.head.gaps[0], /executable/);
  assert.equal(report.head.methodsAnalyzed, 1);
  assert.equal(github.requests.length, 9);
});

for (const [label, source, error] of [
  ['unresolved', 'export type Value = Unknown;', /Unresolved type/],
  ['dependency', `export type { Value } from 'external';`, /Missing package/],
  ['missing', `export type { Value } from './absent';`, /Missing import/],
  ['oversize', ' '.repeat(130 * 1024), /128 KiB/],
]) {
  test(`${label} shared type cannot pass`, async (context) => {
    const report = await local(
      context,
      fixture({ ...base, [shared]: source }, base)
    )();
    assert.equal(report.status, 'incomplete');
    assert.match(report.head.workers[0].gaps[0], error);
    assert.equal(report.head.methodsDiscovered, 2);
    assert.equal(report.head.methodsAnalyzed, 1);
    assert.equal(report.head.workersAnalyzed, 1);
  });
}

test('a competing source in the tree prevents choosing a convenient import', async (context) => {
  const head = { ...base, 'packages/shared/value/index.ts': base[shared] };
  const report = await local(context, fixture(head, base))();
  assert.equal(report.status, 'incomplete');
  assert.match(report.head.workers[0].gaps[0], /Ambiguous import/);
});

test('no syntax-only fallback for inferred methods', async (context) => {
  const head = {
    ...base,
    [api]: base[api].replace(': void {}', ' { return value; }'),
  };
  const report = await local(context, fixture(head, base))();
  assert.equal(report.status, 'incomplete');
  assert.match(report.head.workers[0].gaps[0], /explicit/);
  assert.equal(report.head.workers[0].analyzed.length, 0);
});

const cart = `import { DurableObject } from 'cloudflare:workers';
export class Cart extends DurableObject { reset(): void {} }`;

test('removed TOML Durable Object class links to base', async (context) => {
  const old = {
    'wrangler.toml': `name = 'shop'
main = './src/store.ts'
[[durable_objects.bindings]]
name = 'CART'
class_name = 'Cart'`,
    'src/store.ts': cart,
  };
  const head = { ...old, 'src/store.ts': cart.replace('Cart', 'Basket') };
  const report = await local(context, fixture(head, old))();
  assert.equal(report.findings[0].url, `${url}/blob/${parent}/src/store.ts#L2`);
  assert.equal(report.status, 'incomplete');
  assert.equal(report.base.workers[0].objects[0].name, 'CART');
  assert.match(report.head.workers[0].gaps[0], /binding CART/);
});

test('JSONC main accepts comments and trailing commas', async (context) => {
  const jsonc = {
    'wrangler.jsonc': '{ // no install\n "main":"src/store.ts", }',
    'src/store.ts': cart,
  };
  const clean = await local(context, fixture(jsonc, jsonc))();
  assert.equal(clean.status, 'no_breaking_changes');
});
