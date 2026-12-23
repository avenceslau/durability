---
title: Cloudflare Workflow events (experimental)
description: Project native Workflow events into typed browser messages and stream them over Server-Sent Events.
---

## When should you use it?

Use this when a page needs progress from a [Cloudflare Workflow](https://developers.cloudflare.com/workflows/build/subscribe-to-instance-events/) that may already be running or finished. The Worker receives retained events first, then live ones. There is no polling, separate Durable Object or second event store.

The app creates the run and decides who can observe it. Durability connects an authorized HTTP route to the browser. This API is experimental: pin an exact package version.

## Example

A video renderer reports many internal events. The page only needs to know which steps finished and whether the video is ready. Define those messages once and import the same name on both sides.

### Configure Vite

Use Vite 8 with the [Cloudflare Vite plugin](https://developers.cloudflare.com/workers/vite-plugin/) and add `workflowEventsPlugin()` before `cloudflare()`:

```ts
// vite.config.ts
import { cloudflare } from '@cloudflare/vite-plugin';
import { workflowEventsPlugin } from 'durability/experimental/workflows/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [workflowEventsPlugin(), cloudflare()],
});
```

### Define the public events

```ts
// src/video.workflow-events.ts
import { workflowEvents } from 'durability/experimental/workflows';

export const videoProgress = workflowEvents((event) => {
  switch (event.type) {
    case 'step_completed':
      return { type: 'finished', step: event.stepName };
    case 'sleep_started':
      return { type: 'waiting', seconds: event.durationMs / 1000 };
    case 'workflow_completed':
      return { type: 'ready' };
    case 'workflow_errored':
    case 'workflow_terminated':
      return { type: 'failed' };
    default:
      return null;
  }
});
```

Return a JSON object with a nonempty `type` or `null` to omit the event. The function is synchronous. A non-finite number anywhere in the message interrupts the stream instead of silently becoming `null` in JSON. Two native events can produce the same public message, as with `failed` above.

Only return fields the viewer may see. A step name can itself contain customer data. Map private names to public labels before returning them. Never forward the whole native event: inputs, outputs and errors can contain sensitive data.

### Serve the stream from Hono

```ts
// src/worker.ts
import { Hono } from 'hono';
import { canViewRun } from './access';
import { videoProgress } from './video.workflow-events';

const app = new Hono<{ Bindings: Env }>();

app.get('/api/videos/:id/events', async (c) => {
  const id = c.req.param('id');
  if (!(await canViewRun(c.req.raw, id))) {
    return c.notFound();
  }

  const instance = await c.env.VIDEOS.get(id);
  return videoProgress.stream(c.req.raw, instance);
});

export default app;
```

Here `VIDEOS` is a Workflow binding and `canViewRun` authenticates the viewer and checks access to that run. Run it on **every connection**, including reconnects. An open stream does not reauthorize itself. Handle missing or expired instances in your route. Any framework that accepts a `Response` works.

### Subscribe in the browser

```ts
// src/main.ts
import { videoProgress } from './video.workflow-events';

const unsubscribe = videoProgress.subscribe(
  `/api/videos/${encodeURIComponent(id)}/events`,
  {
    finished: ({ step }) => showStep(step),
    waiting: ({ seconds }) => showDelay(seconds),
    ready: () => showVideo(),
    failed: () => showFailure(),
  },
  { onError: showConnectionWarning, onEnd: stopLoading }
);

// When the page unmounts:
unsubscribe();
```

TypeScript infers the handler names and their messages from the definition. `finished` gets a string `step` and `waiting` gets a number `seconds`. You can omit handlers. The browser checks the message tag and ID, not the types of application fields. Use the matching endpoint. If an older deployment can send a different payload for the same tag, validate it in the handler before using it or give the new shape a new tag.

## Why does it exist?

A browser can't consume a Workers RPC subscription. `stream()` reads one event at a time, runs the projection in the Worker and sends the result as Server-Sent Events (SSE). For example:

```text
id: 7
data: {"type":"finished","step":"encode"}
```

`subscribe()` uses the browser's `EventSource` and dispatches by the projected `type`. Omitting a handler does not hide data from a viewer. Only the projection decides what crosses the network.

## What gets bundled?

Use a dedicated `*.workflow-events.ts` module containing only imports and named `export const name = workflowEvents(...)` definitions. Keep helpers in other files and import them. Use the name `workflowEvents` without an alias.

The Worker build keeps the projection. For client builds the Vite plugin replaces the module with named subscribers **before resolving its imports**. Neither the projection nor its private dependencies are needed in browser JavaScript or source maps. The browser gets `subscribe`, not `stream`. The factory has no browser export, so a standard Vite browser build without the plugin fails rather than bundling the Worker implementation.

TypeScript still checks the original definition. If you import a Worker-only helper there, include its types in the project that checks the definition.

Keep server-only files out of public assets and don't import them separately from client code. The plugin handles these definition modules, not arbitrary imports, server bundles or their source maps.

## Resume and disconnect

- Each handler receives the public message and a second argument, `{ eventId }`. To resume across reloads, save the last processed ID per run and pass `{ cursor: lastId }` as the third argument to `subscribe`. The cursor is exclusive.
- On reconnect, `Last-Event-ID` takes precedence over `?cursor=`. Invalid cursors return 400. Browser resumption tracks received IDs, not successful processing. Handle duplicates and gaps in IDs.
- A Workflow failure is a native event you can project. `onError` reports transport errors or malformed messages. The browser handles network retries; malformed messages close the connection. `EventSource` cannot set custom request headers, so a same-origin route with cookie authentication is a common choice.
- When the native subscription finishes, even if the projection hid the terminal event, the server sends a named `end` event. The client closes the connection and calls `onEnd`. Calling `unsubscribe()` closes the observation without terminating the Workflow.
- The Worker disposes the native subscription on completion, cancellation, request abort or failure. It logs stream and disposal errors on the Worker without forwarding their details to the browser. A keep-alive comment every 15 seconds helps detect idle disconnects without advancing the cursor. Cleanup depends on the runtime reporting cancellation or abort.

## Runtime requirements

Use a binding that implements [`WorkflowInstance.subscribe()`](https://developers.cloudflare.com/workflows/build/workers-api/#subscribe). For local development, use Wrangler 4.132.0 or newer and generate the binding types with `wrangler types`. The 4.x releases of `@cloudflare/workers-types` lack this API. Enable `enable_request_signal` if needed for incoming request abort notifications. Each observer holds one HTTP connection and one native subscription, subject to [retention and runtime limits](https://developers.cloudflare.com/workflows/reference/limits/).
