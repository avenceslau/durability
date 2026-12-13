import { DurableObject } from 'cloudflare:workers';
import { Durability, type DurableCall } from 'durability';
import { Hono } from 'hono';

type Env = {
  JOBS: DurableObjectNamespace<Jobs>;
};

type CountWords = { text: string };

export class Jobs extends DurableObject<Env> {
  private readonly jobs = new Durability({
    context: this.ctx,
    handlers: {
      countWords: async ({ payload }: DurableCall<CountWords>) => ({
        words: payload.text.trim().split(/\s+/u).filter(Boolean).length,
      }),
    },
  });

  submit(id: string, text: string) {
    return this.jobs.countWords({ id, payload: { text } });
  }

  result(id: string) {
    return this.jobs.countWords.getResult(id);
  }

  override alarm(info?: AlarmInvocationInfo) {
    return this.jobs.alarm(info);
  }
}

const isCountWords = (body: unknown): body is CountWords =>
  typeof body === 'object' &&
  body !== null &&
  'text' in body &&
  typeof body.text === 'string';

const app = new Hono<{ Bindings: Env }>();

app.post('/jobs/:id', async (c) => {
  let body: unknown;

  try {
    body = await c.req.json();
  } catch {
    return c.text('Expected JSON', 400);
  }

  if (!isCountWords(body)) {
    return c.text('Expected { "text": string }', 400);
  }

  const id = c.req.param('id');
  // One object keeps the demo simple; choose object names for your workload.
  const jobs = c.env.JOBS.getByName('demo');

  try {
    await jobs.submit(id, body.text);
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === 'DuplicateDurableCallError' ||
        error.name === 'DuplicateDurablePayloadError')
    ) {
      return c.json({ error: error.message }, 409);
    }

    throw error;
  }

  return c.json({ id }, 202);
});

app.get('/jobs/:id', async (c) => {
  const id = c.req.param('id');
  // One object keeps the demo simple; choose object names for your workload.
  const jobs = c.env.JOBS.getByName('demo');

  return c.json(await jobs.result(id));
});

app.all('/jobs/:id', (c) =>
  c.text('Method not allowed', 405, { Allow: 'GET, POST' })
);

app.notFound((c) => c.text('Use POST or GET /jobs/:id', 404));

export default app;
