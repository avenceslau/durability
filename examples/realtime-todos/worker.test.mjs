import assert from 'node:assert/strict';
import test from 'node:test';

import realtimeTodos, { TodoList } from './worker.ts';

test('realtime-todos authenticates and forwards WebSocket upgrades with x-user-id', async () => {
  assert.equal(TodoList.name, 'TodoList');

  const forwarded = [];

  const env = {
    TODO_LISTS: {
      getByName(name) {
        return {
          async fetch(request) {
            forwarded.push({
              name,
              url: request.url,
              userId: request.headers.get('x-user-id'),
              upgrade: request.headers.get('upgrade'),
            });

            return new Response('upgraded', { status: 200 });
          },
        };
      },
    },
  };

  const previousAuthenticate = globalThis.authenticate;

  try {
    globalThis.authenticate = async () => undefined;

    const unauthorized = await realtimeTodos.fetch(
      new Request('https://example.test/lists/work/ws'),
      env
    );

    assert.equal(unauthorized.status, 401);
    assert.equal(await unauthorized.text(), 'Unauthorized');

    globalThis.authenticate = async () => 'user-7';

    const ok = await realtimeTodos.fetch(
      new Request('https://example.test/lists/work/ws', {
        headers: { Upgrade: 'websocket' },
      }),
      env
    );

    assert.equal(ok.status, 200);
    assert.deepEqual(forwarded, [
      {
        name: 'work',
        url: 'https://example.test/lists/work/ws',
        userId: 'user-7',
        upgrade: 'websocket',
      },
    ]);

    const missing = await realtimeTodos.fetch(
      new Request('https://example.test/lists/work/other'),
      env
    );

    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), 'Not found');
  } finally {
    if (previousAuthenticate === undefined) {
      delete globalThis.authenticate;
    } else {
      globalThis.authenticate = previousAuthenticate;
    }
  }
});
