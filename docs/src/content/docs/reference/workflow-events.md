---
title: Cloudflare Workflow events (experimental)
description: Stream selected events from a native Cloudflare Workflow instance to a browser over Server-Sent Events.
---

## When should you use it?

Use this when a page needs progress from a [Cloudflare Workflow](https://developers.cloudflare.com/workflows/build/subscribe-to-instance-events/) that may already be running or finished. Cloudflare supplies retained events first, then live events. There is no `status()` polling, workflow instrumentation, separate Durable Object, or Durability event store. This is not `DurabilityMachine`.

Both entry points are **experimental**. Pin an exact `durability` version; they may change or disappear in a minor release. They need [`WorkflowInstance.subscribe()`](https://developers.cloudflare.com/workflows/build/workers-api/#subscribe). Use Wrangler 4.132.0 or newer, which implements it in `wrangler dev`, and generate your Worker types with its `wrangler types`. The `4.x` releases of `@cloudflare/workers-types` don't include it, and neither does the local runtime in `@cloudflare/vitest-pool-workers` 0.17.0. Durability accepts any subscription with `next()` and `[Symbol.dispose]()`; it does not polyfill it. Enable the `enable_request_signal` compatibility flag if needed for incoming request abort notifications.

## Example

### Browser

```ts
import { workflow } from 'durability/experimental/workflows/client';

const videos = workflow<{ videoId: string }>('/api/videos');
const instance = await videos.create({ params: { videoId: 'v42' } });
const stop = instance.subscribe((event) => {
  console.log(instance.id, event.eventId, event.type, event.data);
});

// On unmount:
stop();
```

To observe an existing run, `get` constructs a local handle without making a request. Pass the last processed event ID for **this instance** to resume after a reload:

```ts
const saved = videos.get(savedInstanceId);
const unsubscribe = saved.subscribe(
  (event) => {
    renderProgress(event.type);
    saveCursor(saved.id, event.eventId);
  },
  {
    cursor: lastProcessedId,
    filter: [
      'step_completed',
      'workflow_completed',
      'workflow_errored',
      'workflow_terminated',
    ],
    onError: () => showConnectionWarning(),
  }
);
```

### Worker

The app owns both routes. In this example `authenticate` verifies the session, `ownsVideo` checks current ownership of a stable video ID, and `canRender` checks permission to start work. Only this app creates instances in `VIDEOS`. It prefixes a fresh UUID with the validated video ID so it can check ownership without a separate lookup table. If other callers can assign IDs, use a trusted app mapping instead. Never treat knowledge of an instance ID as authorization.

```ts
import { workflowEvents } from 'durability/experimental/workflows';
import { authenticate, canRender, ownsVideo } from './access';

interface Env {
  VIDEOS: Workflow<{ videoId: string }>;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const user = await authenticate(request);
    if (!user) {
      return new Response(null, { status: 401 });
    }

    if (request.method === 'POST' && url.pathname === '/api/videos') {
      if (request.headers.get('Origin') !== url.origin || !canRender(user)) {
        return new Response(null, { status: 403 });
      }

      const body = await request
        .json<{ params?: { videoId?: unknown } }>()
        .catch(() => null);
      const videoId = body?.params?.videoId;
      if (typeof videoId !== 'string' || !/^[a-zA-Z0-9]{1,48}$/.test(videoId)) {
        return new Response(null, { status: 400 });
      }
      if (!(await ownsVideo(user, videoId))) {
        return new Response(null, { status: 404 });
      }

      const instance = await env.VIDEOS.create({
        id: `${videoId}_${crypto.randomUUID()}`,
        params: { videoId },
      });
      return Response.json({ id: instance.id }, { status: 201 });
    }

    const match =
      /^\/api\/videos\/(([a-zA-Z0-9]{1,48})_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/events$/.exec(
        url.pathname
      );
    const id = match?.[1];
    const videoId = match?.[2];
    if (
      request.method !== 'GET' ||
      !id ||
      !videoId ||
      !(await ownsVideo(user, videoId))
    ) {
      return new Response(null, { status: 404 });
    }

    const instance = await env.VIDEOS.get(id);
    return workflowEvents(request, instance, {
      project(event) {
        switch (event.type) {
          case 'step_completed':
            return 'Step finished';
          case 'workflow_completed':
            return 'Ready';
          case 'workflow_errored':
            return 'Failed';
          case 'workflow_terminated':
            return 'Stopped';
          default:
            return null;
        }
      },
    });
  },
} satisfies ExportedHandler<Env>;
```

Check the session and current access **on every GET**, including reconnects. A connection already open does not reauthorize itself. Apply your app's rate limits, creation idempotency policy, and handling for missing or expired instances before streaming.

## Why does it exist?

A native subscription is a Worker RPC resource, not a browser stream. `workflowEvents` reads it on demand, frames public JSON as SSE, and disposes it on completion, stream cancellation, request abort, or failure, including when a read is pending. `stop()` closes only the browser's observation. Neither side calls `terminate()` or changes workflow execution.

## Public data and transport

- `project` is required and synchronous. Return `null` to omit the event, or a JSON value to publish `{ eventId, type, data }`. `data` is `unknown` in the browser: validate it before use. The event type, ID, gaps in IDs, and stream completion are observable. Never return the raw event. Inputs, outputs, errors, step names, and configuration may contain secrets. A client-controlled filter is **not** an access policy.
- Use a same-origin base path without a query or fragment. `create` posts JSON `{ params }` and expects a successful JSON `{ id }`; it rejects on failure. IDs here use 1–100 ASCII letters, digits, underscores or hyphens, not starting with a hyphen. `subscribe` opens `GET <base>/<id>/events` via `EventSource`, which doesn't support custom authorization headers.
- `cursor` is an exclusive, nonnegative safe integer. `Last-Event-ID` from the browser takes precedence over `?cursor=`. Each published message has `id: <eventId>`. A nonempty `filter` uses repeated `?filter=step_completed&filter=workflow_completed` parameters, forwarded to Cloudflare. Omit it for all types. Invalid cursors, duplicate active cursor parameters, and empty, unknown or duplicate filter parameters return 400 before subscription.
- Native `done` sends a named `end` event, even if a terminal event was filtered or hidden. The client closes without retrying. Workflow failure is a normal `workflow_errored` event, not a transport error. RPC or projection failure interrupts the stream without `end`. Browser `EventSource` controls network retries and reports errors through optional `onError`; a failed HTTP response or wrong MIME type can permanently stop it. Invalid message data closes the client and calls `onError`. Persistent failures may repeat on reconnect; call `stop()` to stop retries.
- While a read is waiting, an SSE comment every 15 seconds helps surface disconnects without polling the Workflow or moving the cursor. Under `wrangler dev`, an idle disconnect may go unnoticed until the next comment is written. Proxies may still buffer or time out, and cleanup depends on the runtime reporting cancellation or abort. There is no durable cursor or delivery acknowledgement. Browser resumption tracks received IDs, not successful app processing. Handle duplicates, store your own cursor if needed, and respect Cloudflare's [retention and runtime limits](https://developers.cloudflare.com/workflows/reference/limits/). Each observer holds an HTTP stream and a native subscription.
