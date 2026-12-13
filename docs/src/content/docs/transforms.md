---
title: RPC transforms
description: Add timeouts, retries, request context, and instrumentation to Durable Object and service-binding RPC with typed caller and callee transforms.
---

Install `@durability/transforms`. The complete API, including every built-in transform and the experimental cache tiers, is in the [RPC transforms API reference](/reference/transforms/).

```sh
npm install @durability/transforms
```

## When should you use it?

Use transforms when calls between a Worker and a Durable Object, or between Workers over service bindings, need the same cross-cutting behavior at many call sites: a timeout, a retry for idempotent reads, a request ID carried to the callee, or metrics around every method.

There are two halves, and a transform can have either or both:

- **Caller transforms** run in the calling Worker around one call: `stub.with(timeout, 5_000).read()`. Use them for timeouts, retries, and context the caller adds.
- **Callee transforms** run inside a Durable Object or `WorkerEntrypoint` you own, around its methods. Use them for metrics, logging, and reading the context a caller sent.

Choose something simpler when:

- **Only one call site needs the behavior:** write the timeout or retry inline.
- **Work must keep retrying across evictions and restarts:** a caller `retry` lives in the caller's memory; register the work as a [durable operation](/primitives/operations/) instead.
- **You want every binding wrapped automatically:** use the [Vite plugin](/integrations/vite/), which wraps Wrangler bindings and generates the `.with(...)` types, then define transforms as below.

## Example

This counter carries a request ID from the Worker to the Durable Object and logs per-method timings there. The caller bounds both calls with a timeout and retries only the read, because retrying `increment` could apply it twice. It is adapted from the typechecked [`examples/rpc-transforms`](https://github.com/avenceslau/durability/blob/main/examples/rpc-transforms) Worker:

```ts
import { DurableObject } from 'cloudflare:workers';
import {
  applyTransforms,
  createTransformContextTarget,
  createTransformStub,
  defineTransform,
  registerTransform,
  retry,
  timeout,
} from '@durability/transforms';

type Env = { COUNTERS: DurableObjectNamespace<Counter> };
type RequestContext = { requestId?: string };

export class Counter extends DurableObject<Env> {
  // Receives context from caller transforms.
  setContext(context: RequestContext) {
    return createTransformContextTarget(this, context);
  }

  async increment(by: number): Promise<number> {
    const value = ((await this.ctx.storage.get<number>('value')) ?? 0) + by;
    await this.ctx.storage.put('value', value);
    return value;
  }

  async read(): Promise<number> {
    return (await this.ctx.storage.get<number>('value')) ?? 0;
  }
}

const observability = defineTransform<Counter, RequestContext>()
  .caller(
    (requestId: string) =>
      async ({ next }) =>
        next({ context: { requestId } })
  )
  .callee((metric: string) => async ({ method, context, next }) => {
    const startedAt = Date.now();
    try {
      return await next();
    } finally {
      console.log({
        metric,
        method,
        requestId: context.requestId,
        durationMs: Date.now() - startedAt,
      });
    }
  });

// Install the callee side once, at module initialization.
applyTransforms(Counter, {
  all: [registerTransform(observability, 'counter_rpc')],
});

export default {
  async fetch(request, env): Promise<Response> {
    const requestId =
      request.headers.get('x-request-id') ?? crypto.randomUUID();
    const counter = createTransformStub(env.COUNTERS.getByName('global')).with(
      observability,
      requestId
    );

    // Not idempotent: bounded by a timeout, never retried.
    await counter.with(timeout, 5_000).increment(1);

    // Read-only: safe to retry.
    const value = await counter
      .with(timeout, 5_000)
      .with(retry, { retries: 2 })
      .read();

    return Response.json({ requestId, value });
  },
} satisfies ExportedHandler<Env>;
```

**Expected behavior:**

- The caller half of `observability` adds `{ requestId }` to the call's context; it reaches the object through `setContext` with promise pipelining, so it adds no round trip.
- Inside `Counter`, the callee half wraps every method, `increment` included, and logs its metric, method, request ID, and duration.
- Caller transforms run in the order they are appended, so on the read `timeout` wraps `retry`: five seconds bound the first attempt and both retries together, and `CallerTimeoutError` rejects the call when they run out. A timed-out `increment` rejects the same way and is not sent again; it may still have been applied.
- On the callee, transforms registered under `all` run first, then any registered for the invoked method under `methods`.

## Why does it exist?

Without transforms, every call site repeats its own timeout and retry code, a request ID can only reach the callee by adding a parameter to every method, and per-method instrumentation is copied into each method body. Transforms keep that behavior in one typed definition and apply it where the call is made or where the method runs.

**What it guarantees:**

- **Typed options:** `.with(transform, ...options)` checks its options against the transform's caller definition, and context types are shared between the caller and callee halves.
- **Ordered composition:** transforms compose in the order described above.
- **No behavior change by default:** a stub with no transforms attached behaves like the original, including synchronous methods and promise pipelining.

**Where those guarantees stop:**

- **Context is untrusted:** a caller can send any context. Use it for request IDs, tracing, and hints, never as proof of identity, tenancy, or authorization; authenticate on the callee independently.
- **Timeouts do not cancel:** a caller timeout stops waiting while the remote method may keep running.
- **Retries are new calls:** each retry invokes the method again, so retry only idempotent methods or pass an idempotency key.
- **One `next` per handler:** each handler should call `next` from one place; the [`transform-next-once`](/lint/) lint rule enforces it.
- **Install callee transforms once:** `applyTransforms` changes the class prototype and is cumulative, so call it at module initialization, not per request. Methods on objects a call returns, such as a `WorkflowInstance`, are not transformed.

## Built-in transforms and caching

`timeout` and `retry` cover most caller needs. `betterResultCodec`, `errorBoundary`, `abortAsSuccess`, and `largeObjectStream` handle result encoding, error conversion, expected resets, and large results, and `@durability/transforms/cache` adds experimental cached reads. Their options and limits are in the [API reference](/reference/transforms/#built-in-caller-transforms).

`DurabilityRouting.client()` and `DurabilitySemaphore.client()` return transform stubs too, so `routing.with(timeout, 5_000).push(...)` composes the same way; see [routing](/primitives/routing/#transforms-and-build-time-wiring).
