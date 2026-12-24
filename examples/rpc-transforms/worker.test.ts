import assert from 'node:assert/strict';
import test from 'node:test';

import rpcTransforms, { Counter } from './worker.ts';

test('rpc-transforms forwards x-request-id and invokes the Counter stub', async () => {
  assert.equal(Counter.name, 'Counter');

  type Context = { requestId?: string };

  const seenContexts: { name: string; context: Context }[] = [];

  const env = {
    COUNTERS: {
      getByName(name: string) {
        return {
          setContext(context: Context) {
            seenContexts.push({ name, context });

            return {
              async invoke(
                method: string,
                args: Parameters<Counter['increment']>
              ) {
                assert.equal(method, 'increment');

                return 41 + args[0];
              },
            };
          },
          async increment(delta: number) {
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

  const generatedBody = await generated.json<{
    requestId: string;
    value: number;
  }>();

  assert.match(generatedBody.requestId, /^[\da-f-]{36}$/iu);
  assert.equal(generatedBody.value, 42);
});
