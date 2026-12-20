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
pnpm add durability
```

Already have a Worker? Run just `pnpm add durability` in your project and merge the class, routes and binding below into your existing files.

## Create `worker.ts`

Save this complete file next to `package.json`. The `Jobs` Durable Object owns the operation. The default export routes `POST /jobs/:id` to `submit()` and `GET /jobs/:id` to `result()`.

```ts
import { DurableObject } from 'cloudflare:workers';
import { Durability, type DurableCall } from 'durability';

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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const match = /^\/jobs\/([^/]+)$/u.exec(new URL(request.url).pathname);

    if (!match) {
      return new Response('Use POST or GET /jobs/:id', { status: 404 });
    }

    const id = match[1]!;
    // One object keeps the demo simple; choose object names for your workload.
    const jobs = env.JOBS.getByName('demo');

    if (request.method === 'POST') {
      let body: unknown;

      try {
        body = await request.json();
      } catch {
        return new Response('Expected JSON', { status: 400 });
      }

      if (!isCountWords(body)) {
        return new Response('Expected { "text": string }', { status: 400 });
      }

      try {
        await jobs.submit(id, body.text);
      } catch (error) {
        if (
          error instanceof Error &&
          (error.name === 'DuplicateDurableCallError' ||
            error.name === 'DuplicateDurablePayloadError')
        ) {
          return Response.json({ error: error.message }, { status: 409 });
        }

        throw error;
      }

      return Response.json({ id }, { status: 202 });
    }

    if (request.method === 'GET') {
      return Response.json(await jobs.result(id));
    }

    return new Response('Method not allowed', {
      status: 405,
      headers: { Allow: 'GET, POST' },
    });
  },
} satisfies ExportedHandler<Env>;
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
