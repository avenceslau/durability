import assert from 'node:assert/strict';
import test from 'node:test';

import emailQueue, {
  EmailConsumer,
  EmailDelivery,
  redrive,
  routing,
} from './worker.ts';

test('email-queue enforces POST and preserves named exports', async () => {
  assert.equal(EmailConsumer.name, 'EmailConsumer');
  assert.equal(EmailDelivery.name, 'EmailDelivery');
  assert.equal(redrive.name, 'redrive');
  assert.ok(routing.push);

  const rejected = await emailQueue.fetch(
    new Request('https://example.test/', { method: 'GET' }),
    {}
  );

  assert.equal(rejected.status, 405);
  assert.equal(await rejected.text(), 'POST an email array');
});
