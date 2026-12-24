import assert from 'node:assert/strict';
import test from 'node:test';

import type { ReviewInput } from './machine.ts';
import documentReview, { Review } from './worker.ts';

test('invitation retries deduplicate per sending object', async () => {
  const keys: string[] = [];

  const REVIEWERS = {
    async fetch(_url: string, { headers }: RequestInit) {
      const key = new Headers(headers).get('Idempotency-Key');
      assert.ok(key);
      keys.push(key);

      return new Response(null, { status: 204 });
    },
  };

  const invite = (id: string) => {
    const sender = { ctx: { id }, env: { REVIEWERS } };

    return Review.prototype['deliver'].call(sender, {
      attempt: 1,
      stagedAt: 0,
      signal: new AbortController().signal,
      key: 'review:1:0',
      value: { kind: 'invite', documentId: id, reviewers: ['ana'] },
    });
  };

  await invite('first');
  await invite('first');
  await invite('second');

  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[0], keys[2]);
});

test('document-review routes open, withdraw, status, and 404 fallback', async () => {
  assert.equal(Review.name, 'Review');

  const actions: {
    op: 'open' | 'withdraw' | 'status';
    name: string;
    input?: ReviewInput;
  }[] = [];

  let withdrawable = true;

  const env = {
    REVIEWS: {
      getByName(name: string) {
        return {
          async open(input: ReviewInput) {
            actions.push({ op: 'open', name, input });

            return 'inviting';
          },
          async withdraw() {
            actions.push({ op: 'withdraw', name });
            const accepted = withdrawable;
            withdrawable = false;

            return accepted;
          },
          async status() {
            actions.push({ op: 'status', name });

            return undefined;
          },
        };
      },
    },
  };

  const opened = await documentReview.fetch(
    new Request('https://example.test/doc-1/open', {
      method: 'POST',
      body: JSON.stringify(['ana', 'bo']),
    }),
    env
  );

  assert.equal(opened.status, 200);
  assert.equal(await opened.json(), 'inviting');

  const invalid = await documentReview.fetch(
    new Request('https://example.test/doc-1/open', {
      method: 'POST',
      body: JSON.stringify({ reviewers: 'ana' }),
    }),
    env
  );

  assert.equal(invalid.status, 400);

  const notJson = await documentReview.fetch(
    new Request('https://example.test/doc-1/open', {
      method: 'POST',
      body: 'ana, bo',
    }),
    env
  );

  assert.equal(notJson.status, 400);

  const withdrawn = await documentReview.fetch(
    new Request('https://example.test/doc-1/withdraw', { method: 'POST' }),
    env
  );

  assert.equal(withdrawn.status, 200);
  assert.equal(await withdrawn.text(), 'withdrawn');

  const over = await documentReview.fetch(
    new Request('https://example.test/doc-1/withdraw', { method: 'POST' }),
    env
  );

  assert.equal(over.status, 409);

  const status = await documentReview.fetch(
    new Request('https://example.test/doc-1/status'),
    env
  );

  assert.equal(status.status, 200);
  assert.equal(await status.json(), null);

  const missing = await documentReview.fetch(
    new Request('https://example.test/doc-1'),
    env
  );

  assert.equal(missing.status, 404);

  assert.deepEqual(actions, [
    {
      op: 'open',
      name: 'doc-1',
      input: { documentId: 'doc-1', reviewers: ['ana', 'bo'] },
    },
    { op: 'withdraw', name: 'doc-1' },
    { op: 'withdraw', name: 'doc-1' },
    { op: 'status', name: 'doc-1' },
  ]);
});
