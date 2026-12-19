import assert from 'node:assert/strict';
import timers from 'node:timers/promises';
import * as v from 'valibot';

const httpAccepted = 202;
const httpOk = 200;
const expectedWords = 3;
const maxPolls = 12;
const pollIntervalMs = 1000;
const deadlineMs = 30_000;

const outcome = v.union([
  v.object({ status: v.literal('pending') }),
  v.object({
    status: v.literal('completed'),
    result: v.object({ words: v.literal(expectedWords) }),
  }),
]);

export async function check(origin: string, token: string, request = fetch) {
  const id = crypto.randomUUID();
  const url = new URL(`/jobs/${id}`, origin);

  const options = {
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    redirect: 'error',
    signal: AbortSignal.timeout(deadlineMs),
  } satisfies RequestInit;

  const accepted = await request(url, {
    ...options,
    method: 'POST',
    body: JSON.stringify({ text: 'one two three' }),
  });

  assert.equal(accepted.status, httpAccepted);
  assert.deepEqual(await accepted.json(), { id });

  /* oxlint-disable no-await-in-loop */
  for (let attempt = 0; attempt < maxPolls; attempt++) {
    await timers.setTimeout(pollIntervalMs);

    const response = await request(url, options);

    assert.equal(response.status, httpOk);

    const job = v.parse(outcome, await response.json());

    if (job.status === 'completed') {
      return;
    }
  }
  /* oxlint-enable no-await-in-loop */

  throw new Error('Job still pending');
}
