import assert from 'node:assert/strict';
import test from 'node:test';

import accountConcurrency, {
  AccountLimit,
  JobShard,
  limits,
} from './worker.ts';

test('account-concurrency routes POST batches to shards and rejects non-POST', async () => {
  assert.equal(AccountLimit.name, 'AccountLimit');
  assert.equal(JobShard.name, 'JobShard');
  assert.ok(limits.with);

  const submitted: { shard: string; ids: string[] }[] = [];

  const env = {
    JOB_SHARDS: {
      getByName(shard: string) {
        return {
          async submit(jobs: Parameters<JobShard['submit']>[0]) {
            submitted.push({ shard, ids: jobs.map((job) => job.id) });

            return { queued: jobs.map((job) => job.id) };
          },
        };
      },
    },
  };

  const accepted = await accountConcurrency.fetch(
    new Request('https://example.test/', {
      method: 'POST',
      body: JSON.stringify([
        {
          id: 'j1',
          accountId: 'acct-1',
          workflowId: 'wf-1',
          payload: {},
        },
        {
          id: 'j2',
          accountId: 'acct-1',
          workflowId: 'wf-2',
          payload: {},
        },
      ]),
    }),
    env
  );

  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), [{ queued: ['j1', 'j2'] }]);
  assert.equal(submitted.length, 1);
  assert.deepEqual(submitted[0]?.ids, ['j1', 'j2']);

  const rejected = await accountConcurrency.fetch(
    new Request('https://example.test/', { method: 'GET' }),
    env
  );

  assert.equal(rejected.status, 405);
  assert.equal(await rejected.text(), 'POST a job array');
});
