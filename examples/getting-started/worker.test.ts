import assert from 'node:assert/strict';
import test from 'node:test';

import gettingStarted, { Jobs } from './worker.ts';

test('getting-started routes POST, GET, 400, 405, 409, and 404', async () => {
  assert.equal(Jobs.name, 'Jobs');

  const submitted: { name: string; id: string; text: string }[] = [];

  const env = {
    JOBS: {
      getByName(name: string) {
        return {
          async submit(id: string, text: string) {
            if (id === 'dup') {
              const error = new Error('Payload mismatch');
              error.name = 'DuplicateDurablePayloadError';
              throw error;
            }

            submitted.push({ name, id, text });
          },
          async result(id: string) {
            return {
              status: 'completed',
              id,
              result: { words: 3 },
            };
          },
        };
      },
    },
  };

  const accepted = await gettingStarted.fetch(
    new Request('https://example.test/jobs/job-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'one two three' }),
    }),
    env
  );

  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), { id: 'job-1' });
  assert.deepEqual(submitted, [
    {
      name: 'demo',
      id: 'job-1',
      text: 'one two three',
    },
  ]);

  const badJson = await gettingStarted.fetch(
    new Request('https://example.test/jobs/job-1', {
      method: 'POST',
      body: '{invalid',
    }),
    env
  );

  assert.equal(badJson.status, 400);
  assert.equal(await badJson.text(), 'Expected JSON');

  const badBody = await gettingStarted.fetch(
    new Request('https://example.test/jobs/job-1', {
      method: 'POST',
      body: JSON.stringify({ count: 1 }),
    }),
    env
  );

  assert.equal(badBody.status, 400);
  assert.equal(await badBody.text(), 'Expected { "text": string }');

  const conflict = await gettingStarted.fetch(
    new Request('https://example.test/jobs/dup', {
      method: 'POST',
      body: JSON.stringify({ text: 'different' }),
    }),
    env
  );

  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: 'Payload mismatch' });

  const lookup = await gettingStarted.fetch(
    new Request('https://example.test/jobs/job-1'),
    env
  );

  assert.equal(lookup.status, 200);
  assert.deepEqual(await lookup.json(), {
    status: 'completed',
    id: 'job-1',
    result: { words: 3 },
  });

  const methodNotAllowed = await gettingStarted.fetch(
    new Request('https://example.test/jobs/job-1', { method: 'DELETE' }),
    env
  );

  assert.equal(methodNotAllowed.status, 405);
  assert.equal(methodNotAllowed.headers.get('Allow'), 'GET, POST');
  assert.equal(await methodNotAllowed.text(), 'Method not allowed');

  const missing = await gettingStarted.fetch(
    new Request('https://example.test/unknown'),
    env
  );

  assert.equal(missing.status, 404);
  assert.equal(await missing.text(), 'Use POST or GET /jobs/:id');
});
