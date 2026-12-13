---
title: Vite plugin
description: Add .with(...) transforms to every Wrangler binding and wire DurabilityRouting and semaphore clients at build time.
---

Install `@durability/transforms` and import the plugin from `@durability/transforms/vite`. Vite and Wrangler are peer dependencies. The complete API, including caching and custom transforms, is in the [RPC transforms reference](/reference/transforms/).

```sh
npm install @durability/transforms
```

## When should you use it?

Use `doTransforms` when a Worker built with Vite calls Durable Objects or other bindings through `@durability/transforms`, or creates [`DurabilityRouting.client()`](/primitives/routing/) or [`DurabilitySemaphore.client()`](/primitives/semaphore/), and you want those calls wired from your Wrangler config instead of by hand.

Choose it when:

- You want `.with(timeout, …)`, `.with(retry, …)`, or your own [caller transforms](/transforms/) on `env` bindings, typed from Wrangler's inferred binding types.
- You create routing or semaphore clients with `target: SomeDurableObject` and want the export name injected and checked against Wrangler.
- You want broken Durable Object stubs replaced automatically after a failed call (`restoreBrokenStubs`) or generated Workers cache entrypoints (`cacheEntrypoints`).

Choose something simpler when:

- **You do not build with Vite:** wrap bindings with `createTransformStub` or `withTransforms`, and pass `exportName` (or `namespace`) to routing and semaphore clients explicitly.
- **You use no transforms and no routing or semaphore clients:** the plugin has nothing to do.

## Example

Add the plugin to the Worker's Vite config and point it at the Wrangler config:

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import { doTransforms } from '@durability/transforms/vite';

export default defineConfig({
  plugins: [doTransforms({ wrangler: './wrangler.jsonc' })],
});
```

Include the generated `do-transforms.generated.d.ts` (written beside Wrangler's `main` module) in your TypeScript project. Bindings then accept transforms, and routing clients find their Durable Object export without `exportName`:

```ts
import { timeout } from '@durability/transforms';
import { DurabilityRouting } from 'durability/routing';

// Mailbox, Job, and messages are as in the routing guide's example.
const routing = DurabilityRouting.client({
  target: Mailbox, // exportName: 'Mailbox' is injected at build time
  invoke: (stub, messages: FanoutInput<Job>[]) => stub.enqueue(messages),
});

const value = await env.CACHE.with(timeout, 1_000).get('key');
const result = await routing.with(timeout, 5_000).push(messages);
```

**Expected behavior:**

- Every object binding in the Wrangler config (Durable Object namespaces, services, KV, R2, queues, and so on) is wrapped and gains `.with(...)`; vars, secrets, and module blobs are left alone.
- `DurabilityRouting.client({ target: Mailbox, … })` and `DurabilitySemaphore.client({ target: AccountLimit, … })` receive `exportName` from the same-module export, and the build fails if the class is not a local Durable Object declared in Wrangler.
- Without transforms, wrapped bindings behave exactly like the originals, including synchronous methods and RPC pipelining.

Typechecked setups live in [`examples/email-queue`](https://github.com/avenceslau/durability/blob/main/examples/email-queue) and [`examples/account-concurrency`](https://github.com/avenceslau/durability/blob/main/examples/account-concurrency).

## Why does it exist?

Routing and semaphore clients address an application-owned Durable Object class through its namespace, which needs the class's Worker export name. Writing that name by hand next to `target` lets the two drift apart after a rename, and adding transforms to `env` bindings by hand means wrapping each one and re-declaring its type.

**What it guarantees:**

- **Wrangler is the source of truth:** bindings and Durable Object classes come from Wrangler's validated config, so the wiring follows the config instead of a hand-maintained list.
- **Checked export names:** an injected `exportName` always matches a local Durable Object export declared in Wrangler, is appended after other properties so a spread cannot override it, and never replaces an explicit `exportName`.
- **Typed transforms:** generated declarations add `.with(...)` to Wrangler-inferred binding types.

**Where those guarantees stop:**

- **Same-module targets only:** imported classes, re-exports, dynamic targets, and non-inline configs are left alone or rejected; set `exportName` explicitly for them.
- **Order matters:** the plugin must run before other source transforms.
- **Caller transforms run on the caller:** a `timeout` stops waiting but does not cancel the remote call, and `retry` makes new calls, so retry only idempotent methods.
- **Some bindings keep hand-written types:** bindings whose type Wrangler cannot infer, such as cross-Worker services, are wrapped at runtime but keep their own declarations.

## Related

See the [email delivery composition](/compositions/email-delivery/) for routing wired by the plugin, and the [RPC transforms reference](/reference/transforms/) for built-in transforms, `restoreBrokenStubs`, and cache entrypoints.
