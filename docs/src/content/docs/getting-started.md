---
title: Getting started
description: Run a SQLite-backed Durable Object, accept a job, and look up its result.
---

Build a Worker that accepts a word-count job and lets you fetch the result later. You need Node.js 22.19 or newer and pnpm. You only need a Cloudflare account if you deploy.

## Create a Worker project

Start in an empty directory with the published `durability` package:

```sh
mkdir durability-demo
cd durability-demo
pnpm init
pnpm add durability hono
```

Already have a Worker? Install `durability` and merge the class, routes and binding below into your project. The example uses `hono` for routing. If you already have a router, you can use it instead.

## Create `worker.ts`

Save this complete file next to `package.json`. The `Jobs` Durable Object owns the operation. The Hono app routes `POST /jobs/:id` to `submit()` and `GET /jobs/:id` to `result()`.

```ts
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
```

`await jobs.submit(...)` waits for Durability to persist the job, not for the word count to finish. The handler may start immediately. If the object is evicted, its physical alarm lets pending work resume through `alarm()`.

## Create `wrangler.jsonc`

Save this file next to `worker.ts`. It binds `env.JOBS` to the exported `Jobs` class and creates a SQLite-backed Durable Object.

```jsonc
{
  "name": "durability-getting-started",
  "main": "worker.ts",
  "compatibility_date": "2026-07-07",
  "durable_objects": {
    "bindings": [{ "name": "JOBS", "class_name": "Jobs" }],
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Jobs"] }],
}
```

Use `new_sqlite_classes`, not `new_classes`. Durability creates its own tables when the helper is constructed. In an existing project, add a new migration tag rather than editing a deployed migration.

## Run locally

From the directory containing both files, generate the Workers types and start the local server:

```sh
pnpm dlx wrangler@4 types
pnpm dlx wrangler@4 dev
```

Leave Wrangler running. The commands below use the default address, `http://localhost:8787`. If Wrangler prints a different port, use that instead.

## Submit and read a job

In another terminal:

```sh
curl -i http://localhost:8787/jobs/word-count-1 \
  -H 'Content-Type: application/json' \
  -d '{"text":"durable work survives retries"}'

curl http://localhost:8787/jobs/word-count-1
```

The POST returns `202` after acceptance. The GET eventually returns:

```json
{ "status": "completed", "result": { "words": 4 } }
```

A lookup can also return `not_found`, `pending`, or `failed`. A pending result includes retry context; a failed result includes a serialized error. See [reading results](/primitives/operations/#reading-results).

Repeat the same POST with the same ID and text: it is a no-op, including after completion. Change the text while reusing the ID and the example returns `409`: IDs cannot silently acquire a new payload. Use a new ID for new logical work.

## Deploy the example

```sh
pnpm dlx wrangler@4 login
pnpm dlx wrangler@4 deploy
```

This is an unauthenticated demo with one object named `demo`. Before exposing real work, add authentication, authorization, request limits, and a naming strategy appropriate to your workload. For external effects, forward the stable operation `id` to an idempotent receiver.

Next: [concepts and guarantees](/concepts/), [choosing capabilities](/capabilities/), and the [production checklist](/production/).
