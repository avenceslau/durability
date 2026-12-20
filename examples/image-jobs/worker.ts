/**
 * `Durability` example: at-least-once operations with a stable idempotency key.
 *
 * A resize request is registered durably and survives eviction, restarts, and
 * transient API failures. The handler runs at least once; passing the stable
 * call id as the resize idempotency key lets the image service collapse
 * duplicate attempts into one effect. The persisted result is read back with
 * `getResult`.
 */
import { DurableObject } from 'cloudflare:workers';
import { Durability, NonRetryableError, type DurableCall } from 'durability';
import { Hono } from 'hono';

type Env = {
  IMAGE_JOBS: DurableObjectNamespace<ImageJobs>;
  /** Upstream image service; resize calls must be idempotent. */
  IMAGE_API: Fetcher;
};

type ResizeInput = { imageId: string; width: number };

type ResizeOutput = { url: string };

export class ImageJobs extends DurableObject<Env> {
  private readonly durability = new Durability({
    context: this.ctx,
    handlers: {
      resizeImage: async ({
        id,
        payload,
        signal,
      }: DurableCall<ResizeInput>): Promise<ResizeOutput> => {
        // Permanent input problems should not burn retry attempts.
        if (!Number.isInteger(payload.width) || payload.width <= 0) {
          throw new NonRetryableError(`Invalid width ${payload.width}`);
        }

        // The idempotency key lets the upstream service deduplicate a retry
        // whose previous attempt succeeded after we stopped waiting.
        const response = await this.env.IMAGE_API.fetch(
          'https://image-api/resize',
          {
            method: 'POST',
            headers: { 'Idempotency-Key': id },
            body: JSON.stringify(payload),
            signal,
          }
        );

        if (!response.ok) {
          throw new Error(`Resize failed with ${response.status}`);
        }

        return response.json();
      },
    },
    attemptTimeoutMs: 60_000,
    retries: { maxAttempts: 5 },
  });

  /** Resolves once the job is durably registered, not when it completes. */
  resize(imageId: string, width: number) {
    return this.durability.resizeImage({
      id: `resize:${imageId}:${width}`,
      payload: { imageId, width },
    });
  }

  result(imageId: string, width: number) {
    return this.durability.resizeImage.getResult(`resize:${imageId}:${width}`);
  }

  alarm(info?: AlarmInvocationInfo) {
    return this.durability.alarm(info);
  }
}

const app = new Hono<{ Bindings: Env }>();

app.post('/:imageId/resize', async (c) => {
  const imageId = c.req.param('imageId');
  const width = Number(c.req.query('width') ?? 512);
  const jobs = c.env.IMAGE_JOBS.getByName(imageId);

  await jobs.resize(imageId, width);

  return c.text('registered', 202);
});

app.get('/:imageId/result', async (c) => {
  const imageId = c.req.param('imageId');
  const width = Number(c.req.query('width') ?? 512);
  const jobs = c.env.IMAGE_JOBS.getByName(imageId);

  return c.json(await jobs.result(imageId, width));
});

app.notFound((c) =>
  c.text('Expected /:imageId/resize or /:imageId/result', 404)
);

export default app;
