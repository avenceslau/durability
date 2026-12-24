import assert from 'node:assert/strict';
import test from 'node:test';

import imageJobs, { ImageJobs } from './worker.ts';

test('image-jobs routes resize, result, width query, and 404 fallback', async () => {
  assert.equal(ImageJobs.name, 'ImageJobs');

  const calls: {
    op: 'resize' | 'result';
    name: string;
    imageId: string;
    width: number;
  }[] = [];

  const env = {
    IMAGE_JOBS: {
      getByName(name: string) {
        return {
          async resize(imageId: string, width: number) {
            calls.push({
              op: 'resize',
              name,
              imageId,
              width,
            });
          },
          async result(imageId: string, width: number) {
            calls.push({
              op: 'result',
              name,
              imageId,
              width,
            });

            return {
              status: 'completed',
              result: { url: `/${imageId}/${width}` },
            };
          },
        };
      },
    },
  };

  const resized = await imageJobs.fetch(
    new Request('https://example.test/hero/resize?width=800', {
      method: 'POST',
    }),
    env
  );

  assert.equal(resized.status, 202);
  assert.equal(await resized.text(), 'registered');

  const lookupResponse = await imageJobs.fetch(
    new Request('https://example.test/hero/result'),
    env
  );

  assert.equal(lookupResponse.status, 200);
  assert.deepEqual(await lookupResponse.json(), {
    status: 'completed',
    result: { url: '/hero/512' },
  });

  assert.deepEqual(calls, [
    {
      op: 'resize',
      name: 'hero',
      imageId: 'hero',
      width: 800,
    },
    {
      op: 'result',
      name: 'hero',
      imageId: 'hero',
      width: 512,
    },
  ]);

  const notFound = await imageJobs.fetch(
    new Request('https://example.test/hero/other'),
    env
  );

  assert.equal(notFound.status, 404);
  assert.equal(
    await notFound.text(),
    'Expected /:imageId/resize or /:imageId/result'
  );
});
