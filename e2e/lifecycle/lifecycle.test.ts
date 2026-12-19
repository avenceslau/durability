import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from './lifecycle.ts';

async function setup(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'durability-'));
  context.after(() => rm(directory, { recursive: true, force: true }));

  return directory;
}

const args = ['getting-started'];

async function deployment(
  context: TestContext,
  deploy: () => void,
  signal: AbortSignal
) {
  const directory = await setup(context);
  const actions: string[] = [];
  const stages = new Set<string>();

  try {
    await run(
      args,
      'account',
      directory,
      async () => {},
      async (action, stage) => {
        stages.add(stage);
        actions.push(action);

        if (action === 'deploy') {
          deploy();
        }
      },
      signal
    );
  } finally {
    assert.deepEqual(actions, ['deploy', 'destroy']);
    assert.equal(stages.size, 1);
    assert.deepEqual(await readdir(directory), []);
  }
}

test('destroys a successful deployment', async (context) => {
  await deployment(context, () => {}, context.signal);
});

test('destroys a partial deployment', async (context) => {
  await assert.rejects(
    deployment(
      context,
      () => {
        throw new Error('partial deployment');
      },
      context.signal
    ),
    /partial deployment/
  );
});

test('destroys after interruption', async (context) => {
  const stop = new AbortController();

  await assert.rejects(
    deployment(context, () => stop.abort(), stop.signal),
    { name: 'AbortError' }
  );
});

test('blocked preflight issues no commands', async (context) => {
  const directory = await setup(context);
  const actions: string[] = [];

  await assert.rejects(
    run(
      args,
      'account',
      directory,
      async () => {
        throw new Error('budget');
      },
      async (action) => {
        actions.push(action);
      },
      context.signal
    ),
    /budget/
  );

  assert.deepEqual(actions, []);
  assert.deepEqual(await readdir(directory), []);
});

test('failed cleanup can only retry its own stage and account without billing', async (context) => {
  const directory = await setup(context);
  const { signal } = new AbortController();
  await assert.rejects(
    run(
      args,
      'account',
      directory,
      async () => {},
      async (action) => {
        if (action === 'destroy') {
          throw new Error('destroy');
        }
      },
      signal
    ),
    /destroy/
  );

  const [stage] = await readdir(directory);
  assert.ok(stage);
  assert.match(stage, /^e2e-[a-f0-9]{32}$/);

  const calls: string[] = [];

  const cleanup = (account: string, target: string) =>
    run(
      ['destroy', target],
      account,
      directory,
      async () => {
        calls.push('billing');
      },
      async (action, saved) => {
        calls.push(`${action} ${saved}`);
      },
      signal
    );

  await assert.rejects(cleanup('other', stage), /account/);
  await assert.rejects(cleanup('account', '../other'), /Invalid run arguments/);
  await cleanup('account', stage);
  await assert.rejects(cleanup('account', stage));
  assert.deepEqual(calls, [`destroy ${stage}`]);
});
