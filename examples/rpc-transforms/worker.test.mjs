import assert from 'node:assert/strict';
import test from 'node:test';

import rpcTransforms, { Counter } from './worker.ts';

test('rpc-transforms forwards x-request-id and invokes the Counter stub', async () => {
  assert.equal(Counter.name, 'Counter');

  const seenContexts = [];

  const env = {
    COUNTERS: {
      getByName(name) {
        return {
          setContext(context) {
            seenContexts.push({ name, context });

            return {
              async invoke(method, args) {
                assert.equal(method, 'increment');

                return 41 + args[0];
              },
            };
          },
          async increment(delta) {
            return delta;
          },
        };
      },
    },
  };

  const response = await rpcTransforms.fetch(
    new Request('https://example.test/anything', {
      headers: { 'x-request-id': 'req-42' },
    }),
    env
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { requestId: 'req-42', value: 42 });
  assert.deepEqual(seenContexts, [
    { name: 'global', context: { requestId: 'req-42' } },
  ]);

  const generated = await rpcTransforms.fetch(
    new Request('https://example.test/anything'),
    env
  );

  assert.equal(generated.status, 200);

  const generatedBody = await generated.json();
  assert.match(generatedBody.requestId, /^[\da-f-]{36}$/iu);
  assert.equal(generatedBody.value, 42);
});
