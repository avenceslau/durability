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

for (const outcome of ['success', 'partial', 'interrupt', 'blocked']) {
  test(`lifecycle: ${outcome}`, async (context) => {
    const directory = await setup(context);
    const stop = new AbortController();
    const actions: string[] = [];
    const stages = new Set<string>();

    const execution = run(
      args,
      'account',
      directory,
      async () => {
        if (outcome === 'blocked') {
          throw new Error('budget');
        }
      },
      async (action, stage) => {
        stages.add(stage);
        actions.push(action);

        if (action === 'deploy' && outcome === 'partial') {
          throw new Error('deploy');
        }

        if (action === 'deploy' && outcome === 'interrupt') {
          stop.abort();
        }
      },
      stop.signal
    );

    if (outcome === 'success') {
      await execution;
    } else {
      await assert.rejects(execution);
    }

    assert.deepEqual(
      actions,
      outcome === 'blocked' ? [] : ['deploy', 'destroy']
    );
    assert.equal(stages.size, outcome === 'blocked' ? 0 : 1);
    assert.deepEqual(await readdir(directory), []);
  });
}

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
  await assert.rejects(cleanup('account', '../other'));
  await cleanup('account', stage);
  await assert.rejects(cleanup('account', stage));
  assert.deepEqual(calls, [`destroy ${stage}`]);
});
