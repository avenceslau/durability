import assert from 'node:assert/strict';
import test from 'node:test';

import eventTopics, { Partition } from './worker.ts';

test('event-topics routes GET polling and 405 fallback', async () => {
  assert.equal(Partition.name, 'Partition');

  const polled = [];
  const committed = [];

  const env = {
    PARTITIONS: {
      getByName(name) {
        return {
          async consume(group, limit) {
            polled.push({ name, group, limit });

            if (name.endsWith(':0')) {
              return {
                records: [
                  {
                    offset: 1,
                    body: {
                      topic: 'orders',
                      partitionKey: 'a',
                      payload: 'p',
                    },
                  },
                ],
                nextOffset: 2,
                lag: 0,
              };
            }

            return {
              records: [],
              nextOffset: 0,
              lag: 0,
            };
          },
          async commit(group, offset) {
            committed.push({ name, group, offset });
          },
        };
      },
    },
  };

  const response = await eventTopics.fetch(
    new Request('https://example.test/?topic=orders&group=billing'),
    env
  );

  assert.equal(response.status, 200);

  const pages = await response.json();
  assert.equal(pages.length, 8);
  assert.deepEqual(pages[0], {
    nextOffset: 2,
    lag: 0,
    handled: 1,
  });
  assert.equal(polled.length, 8);
  assert.deepEqual(committed, [
    {
      name: 'orders:0',
      group: 'billing',
      offset: 2,
    },
  ]);

  const methodNotAllowed = await eventTopics.fetch(
    new Request('https://example.test/', { method: 'DELETE' }),
    env
  );

  assert.equal(methodNotAllowed.status, 405);
  assert.equal(await methodNotAllowed.text(), 'POST events or GET ?group=');
});
