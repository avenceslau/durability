# @durability/lint

Oxlint rules for Cloudflare Durable Object durability integrations.

## Install

```sh
npm install --save-dev oxlint @durability/lint
```

## Configure

Create `oxlint.config.ts` at the project root:

```ts
import { durability } from '@durability/lint';

export default durability();
```

`durability()` registers the plugin once and enables the core rules as errors. Both [optional categories](#categories) are off by default.

- `durability({ workflows: true, opinionatedCf: true })` adds both optional groups to the core rules.
- `durability({ all: true })` enables every group. Explicit group settings take precedence over `all`.
- `durability({ core: false, workflows: true })` enables only the Workflows rules.

The helper returns a regular Oxlint config. Extend it to change individual rules without changing the preset:

```ts
import { durability } from '@durability/lint';
import { defineConfig } from 'oxlint';

export default defineConfig({
  extends: [durability({ all: true })],
  rules: {
    'durability/no-console-outside-step': 'error',
  },
});
```

## Categories

### `opinionated-cf` (opt-in)

The `opinionated-cf` preset covers how teams organize, deploy and operate Workers:

- [`one-durable-object-per-worker`](#one-durable-object-per-worker) (`error`)
- [`require-hono`](#require-hono) (`error`)
- [`workflow-await-promises`](#workflow-await-promises) (`error`)
- [`no-zero-retries`](#no-zero-retries) (`error`)
- [`service-worker-layout`](#service-worker-layout) (`error`)

### `workflows` (opt-in)

The `workflows` category groups opt-in rules based on the [Cloudflare Rules of Workflows](https://developers.cloudflare.com/workflows/build/rules-of-workflows/):

- [`no-nested-steps`](#no-nested-steps) (`error`)
- [`no-step-outer-mutation`](#no-step-outer-mutation) (`error`)
- [`no-workflow-event-mutation`](#no-workflow-event-mutation) (`error`)
- [`no-nondeterminism-outside-step`](#no-nondeterminism-outside-step) (`error`)
- [`deterministic-step-name`](#deterministic-step-name) (`error`)
- [`no-unsafe-promise-race`](#no-unsafe-promise-race) (`error`)
- [`await-workflow-steps`](#await-workflow-steps) (`error`)
- [`no-console-outside-step`](#no-console-outside-step) (`warn`)

When both `opinionated-cf` and `workflows` are enabled together, overlapping rules deduplicate automatically so each issue is reported once (for example, dangling step promises are reported by `await-workflow-steps` while other unawaited workflow promises are reported by `workflow-await-promises`, non-deterministic step names are reported by `deterministic-step-name`, and `event` mutations inside `step.do()` are reported by `no-workflow-event-mutation`).

The presets are also available as `categories.workflows` and `categories['opinionated-cf']` from `@durability/lint`, or as `@durability/lint/workflows.json` and `@durability/lint/opinionated-cf.json` for JSON configs. You can enable any rule individually in `rules`.

## Called functions

Rules that check what runs in a place, such as the constructor, `alarm()` or a transaction callback, also follow the functions called there, through any number of calls: methods of the same class called through `this`, including function-valued fields, and functions declared in the same file. The call written in that place is reported. Inherited methods, functions imported from another file and functions passed around as values are not followed.

## `abort-after-sync`

**What it catches:** `ctx.abort()` without first awaiting `storage.sync()` on the same object, or with another write or `await` in between.

**Why:** `abort()` discards unflushed writes. That includes an awaited `put()`, a change to an alarm, or a write from `transactionSync()`. Neither a storage read nor a microtask flushes those writes. `sync()` does.

The rule checks `abort()` on `ctx` and `state` receivers, including private fields such as `this.#ctx`. A [called function](#called-functions) whose last statement awaits `storage.sync()` also counts.

```ts
async reset(reason: string) {
  await this.ctx.storage.sync();
  this.semaphore.dispose();
  this.runController.abort(new Error(reason));
  this.logger.debug(reason);
  this.ctx.abort(reason);
}
```

Once `sync()` resolves and no `await` follows, nothing else runs before `abort()` except that code, so only its own writes can be lost. The rule looks back from `abort()` through the statements before it, and out of the blocks, `if` and `switch` branches, labelled statements and `try`, `catch` and `finally` blocks that contain it, for the nearest such `sync()`. A `sync()` inside a branch, a loop or a `try` block that the `abort()` follows does not count, and neither does one outside a loop or a callback that contains the `abort()`, such as `queueMicrotask(() => this.ctx.abort())`.

Everything written between the `sync()` and the `abort()`, including the `abort()` arguments, earlier `switch` cases that can fall through and conditions on the way, must not:

- `await`, `yield`, use `for await` or `await using`, or contain an async function;
- call anything on the state or on a storage object, such as `put()`, `delete()`, `deleteAll()`, `setAlarm()`, `deleteAlarm()`, `transaction()`, `transactionSync()`, `kv` and `sql` calls, or reads;
- pass the state, a storage object, or the object holding the state, such as `this`, to a call, also inside an object or array literal;
- call an async [called function](#called-functions), or one that does any of the above, through any number of calls;
- call a method of `this` or `super` that cannot be followed, such as an inherited method, because it can reach the state through `this`.

Other calls the rule cannot follow, such as imported functions and methods of other objects like a logger, a timer or an `AbortController`, are assumed not to write: they can only reach the storage through a reference passed to them, which is rejected, or one they already hold, which the rule does not track. A branch skipped on the way, such as the `if` branch of an `abort()` in `else`, is not checked. Abort calls on other receivers, such as `AbortController`, are ignored.

## `alarm-runner-only`

**What it catches:** An `alarm()` method that does more than delegate to the `Durability`, `DurabilityAlarms`, `DurabilityFanout` or `DurabilityScheduler` instance the class holds.

**Why:** All of an object's helpers share one physical alarm. If a cleanup task throws before the scheduler runs, unrelated jobs due at the same time have to wait for a retry. Register the cleanup as scheduled work instead.

```ts
class ImageJobs extends DurableObject<Env> {
  private readonly durability = new Durability({ context: this.ctx, handlers });

  alarm(info?: AlarmInvocationInfo) {
    return this.durability.alarm(info);
  }
}
```

A `setAlarm()` or `deleteAlarm()` reached through a [function declared outside the class](#called-functions) is rejected too. When several helpers share a `DurabilityScheduler`, delegate to the scheduler instead. Helpers imported from `durability` under another name (`import { Durability as Jobs }`) or through a namespace import (`new durability.Durability(...)`) are recognized too.

## `no-alarm-changes-in-alarm-handler`

**What it catches:** Calls to `setAlarm()` or `deleteAlarm()` inside an `alarm` method or class field, including calls on a transaction handle.

**Why:** When `alarm()` throws, the platform retries it with backoff. Setting a later alarm can delay the retry, setting an earlier one can start a fresh run without backoff, and deleting the alarm can lose the retry entirely. Let Durability schedule the next wake.

```ts
class Reports extends DurableObject<Env> {
  private readonly durability = new Durability({ context: this.ctx, handlers });

  alarm(info?: AlarmInvocationInfo) {
    return this.durability.alarm(info);
  }
}
```

[Functions called from the handler](#called-functions) are followed, and the call that leads to the alarm change is reported.

## `no-alarm-changes-in-constructor`

**What it catches:** Changing the alarm or scheduling work from a constructor or instance field initializer.

**Why:** A constructor runs whenever the object loads, including when it wakes to deliver an alarm. A subscription that schedules renewal for 30 days from construction can keep postponing its own renewal forever. Schedule it when the customer subscribes.

The rule checks:

- `setAlarm()` and `deleteAlarm()` on any receiver, including a transaction handle;
- durability calls that schedule work: `Durability` and `DurabilityAlarms` handler methods, `purgeBefore()`, a named alarm's `cancel()`, and `alarm()` on every helper, `DurabilityFanout.enqueue()`, `DurabilityOutbox.stage()`, `DurabilitySchedule.set()`, `reschedule()` and `cancel()`, `DurabilityTopology.update()` and `delete()`, `DurabilitySemaphore.handle()`, and `DurabilitySemaphoreQueue.enqueue()`, `release()` and `cancel()`.

Code that runs as part of the constructor counts: callbacks passed to `blockConcurrencyWhile()`, functions invoked in place, and `.then()`, `.catch()` and `.finally()` callbacks. Handlers and listeners declared there run later and are not checked. Constructing a helper, registering a `lifecycle()` listener and reads such as `getResult()` are accepted. Schedule from the request that creates the work instead:

```ts
class Subscription extends DurableObject<Env> {
  private readonly alarms = new DurabilityAlarms({
    context: this.ctx,
    handlers,
  });

  subscribe(at: number) {
    return this.alarms.renew(at);
  }

  alarm(info?: AlarmInvocationInfo) {
    return this.alarms.alarm(info);
  }
}
```

Helpers are recognized as class fields, `this` fields assigned in the constructor and local variables created with `new`, under imported aliases too. [Functions called during construction](#called-functions) are followed, and the call in the constructor is reported.

## `no-delete-all-in-transaction`

**What it catches:** `deleteAll()` inside a `transaction()` or `transactionSync()` callback, including calls through a transaction handle.

**Why:** An async transaction rejects `deleteAll()` with `Cannot call deleteAll() within a transaction`. In a synchronous transaction the deletion can take effect outside the transaction: even if the callback fails, the data, alarm and SQL tables stay deleted. Keep the deletion separate.

```ts
await this.ctx.storage.deleteAll();
await this.ctx.storage.transaction(async (txn) => {
  await txn.put('state', 'empty');
});
```

A `deleteAll()` reached through a [function called in the callback](#called-functions) is rejected too. Writing after `deleteAll()` outside a transaction works. SQLite-backed objects lose their tables, so recreate the schema before inserting again.

## `no-deferred-storage-writes`

**What it catches:** Storage writes deferred to a timer or a promise the request does not await.

**Why:** The output gate holds the response until writes already issued are stored. It cannot protect a write that hasn't started yet. If the object resets while the renderer is running, the caller can see success even though no result was saved.

The rule rejects storage writes (`put()`, `delete()`, `deleteAll()`, `setAlarm()`, `deleteAlarm()`, `transaction()`, `transactionSync()`, `kv.put()`, `kv.delete()` and `sql.exec()` other than a static `SELECT`) in:

- `setTimeout()` and `setInterval()` callbacks;
- `.then()`, `.catch()` and `.finally()` callbacks on a promise that is discarded with `void`, left as a statement, or passed to `waitUntil()`;
- an async function invoked in place and discarded the same way, when the write comes after any `await` in it.

```ts
this.ctx.waitUntil(
  (async () => {
    const result = await this.env.RENDERER.render(job);
    await this.ctx.storage.put('result', result); // rejected
  })()
);
```

A write issued before the request returns is held by the output gate even when it is not awaited, so `void this.ctx.storage.put('job', job)` and `this.ctx.waitUntil(this.ctx.storage.put('job', job))` are accepted by this rule. Await the work, or store what is needed before responding and finish the work from an alarm. Storage is recognized by a receiver named `storage`. [Called functions](#called-functions) are followed: a call from deferred work to a function that writes is rejected, and so is a dropped call, such as `void this.save()`, to an async function that writes after an await.

## `no-wait-until-in-durable-object`

**What it catches:** `waitUntil()` on Durable Object state, including `this.ctx` and `this.#state`.

**Why:** Keeping a promise alive doesn't give it a retry. If a deploy resets the object halfway through publishing a report, the caller may already have received a successful response. Persist the request before responding so an alarm can finish the job.

The [Durable Object state reference](https://developers.cloudflare.com/durable-objects/api/state/#waituntil) describes how long the promise can keep an object in memory:

> A promise passed to `waitUntil` prevents eviction until it settles or for up to 15 minutes, whichever comes first. This lets work continue after the client disconnects. It does not affect when a request or RPC completes.

The [Workers context reference](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil) adds: "Do not use `waitUntil()` to keep a Durable Object alive during normal request or RPC handling." Before the `durable_object_io_tasks_prevent_eviction` compatibility flag, on by default from compatibility date 2026-10-01, a pending `waitUntil()` did not prevent eviction at all.

The rule recognizes `ctx` and `state` receivers in classes that extend `DurableObject` from `cloudflare:workers` (including aliases and namespace imports) or hold a Durability helper recognized by `alarm-runner-only`. Here a durable operation records the work before `submit` returns:

```ts
class Reports extends DurableObject<Env> {
  private readonly durability = new Durability({
    context: this.ctx,
    handlers: {
      publish: ({ id, payload }: DurableCall<Report>) =>
        this.env.REPORTS.publish(payload, { idempotencyKey: id }),
    },
  });

  submit(report: Report) {
    return this.durability.publish({
      id: `publish:${report.id}`,
      payload: report,
    });
  }

  alarm(info?: AlarmInvocationInfo) {
    return this.durability.alarm(info);
  }
}
```

A call to a [function declared outside the class](#called-functions) that calls `waitUntil()` on a `ctx` or `state` receiver, such as `sendLater(this.ctx, job)`, is rejected at the call. `waitUntil()` in module Worker handlers, `WorkerEntrypoint` classes and other classes, and on other receivers, is accepted. There is no autofix: removing `waitUntil()` changes when the object can hibernate or be evicted.

## `transaction-sync-callback`

**What it catches:** An `async` callback passed to `transactionSync()`, including a method reference such as `transactionSync(this.reset)`. The rule also follows [called functions](#called-functions) that write to storage after an `await`.

**Why:** `transactionSync()` commits when its callback returns. An async callback returns a promise at the first `await`. A debit before that point can commit even if the matching credit fails afterwards.

```ts
this.ctx.storage.transactionSync(() => {
  this.ctx.storage.sql.exec('UPDATE jobs SET state = ?', 'done');
});
```

## `transform-next-once`

**What it catches:** More than one call site for `next` in a transform handler, even in mutually exclusive branches.

**Why:** Calling `next()` twice can send the same RPC twice. A later edit can make two previously exclusive branches both run. Keeping a single call site makes that easier to spot.

The rule counts call sites, not executions. A loop or callback can still call `next()` repeatedly.

```ts
const invalid = defineTransform().caller((_options) => async ({ next }) => {
  await next();
  return next();
});
```

Caller and callee handlers are checked separately. The rule supports inline context-style access such as `transformContext.next()`, renamed destructured bindings such as `{ next: proceed }`, simple aliases, and calls from nested closures. Unrelated bindings that shadow the transform's `next` function are ignored. Because Oxlint plugins do not receive TypeScript type information, separately declared handlers are recognized by a destructured `next` property in their first parameter.

## `durability-migrations-only`

**What it catches:** Static `CREATE TABLE`, `CREATE TEMP TABLE` and `CREATE TEMPORARY TABLE` statements outside a `DurableMigrations` list, and `DOQB` builders that use the wrong history table.

**Why:** If a request creates `jobs` directly, migration history has no record of it. A later migration can fail on an existing object because the table already exists, even though it passes on a fresh database.

Keywords are matched case-insensitively across whitespace. The rule supports explicit annotations, `satisfies`, and aliased type imports from `durability` or `@durability/storage`.

```ts
import type { DurableMigrations } from '@durability/storage';

const migrations = [
  {
    name: '0001_create_jobs',
    up: 'CREATE TABLE jobs (id TEXT PRIMARY KEY);',
    down: 'DROP TABLE jobs;',
  },
] satisfies DurableMigrations;
```

Raw table creation is rejected:

```ts
this.ctx.storage.sql.exec('CREATE TABLE jobs (id TEXT PRIMARY KEY);');
```

Static analysis covers string literals, template literals whose substitutions are themselves static strings, and nested `+` concatenations of those expressions. The outermost static expression is reported once. Expressions containing identifiers, calls, or other values that cannot be resolved without executing the program are ignored.

The rule also requires `DOQB` migration builders imported from `workers-qb` to use the namespaced migration-history table:

```ts
const builder = new DOQB(this.ctx.storage.sql).migrations({
  migrations,
  tableName: 'durability_migrations',
});
```

Imported `DOQB` aliases, direct construction, local builder variables, and public or private class fields used through `this` are recognized. Simple assignments are followed only when every write can be proven to originate from the imported constructor. Lexically shadowed and unrelated same-name values are ignored.

## `one-durable-object-per-worker`

_Category: `opinionated-cf` (opt-in)_

**What it catches:** A Worker entrypoint that exports more than one concrete Durable Object class. The limit is on classes, not instances or bindings to classes in other Workers.

**Why:** You deploy a Worker, not an individual class. If `BillingObject` and `InvoiceObject` share a Worker, a billing hotfix can reset active invoice objects and interrupt invoices in progress. With [separate Workers](https://developers.cloudflare.com/durable-objects/best-practices/architecture-guidance/#split-workers-by-class-family), you can deploy or roll back billing without restarting any invoice objects.

Cloudflare [defers code updates](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/) by default to give active objects time to hibernate. A busy object can still reset when the delay expires. An immediate update skips that wait for every class in the Worker.

```ts
import { DurableObject } from 'cloudflare:workers';

export class BillingObject extends DurableObject<Env> {}

export default {
  fetch(request: Request, env: Env) {
    return env.BILLING.getByName('default').fetch(request);
  },
};
```

Exporting multiple concrete Durable Object classes from the same Worker entrypoint is rejected:

```ts
import { DurableObject } from 'cloudflare:workers';

export class BillingObject extends DurableObject<Env> {}
export class InvoiceObject extends DurableObject<Env> {} // rejected

export default {
  fetch() {
    return new Response('ok');
  },
};
```

This includes direct exports, aliases, namespace imports (`import * as cf from 'cloudflare:workers'`), local subclasses, re-exports (`export { A } from './a'`, `export * from './dos'`), and local `durable_objects.bindings` / `migrations` declared in a nearby `wrangler.jsonc`, `wrangler.json`, or `wrangler.toml`.

Unrelated exports (plain classes, functions, constants, `WorkerEntrypoint`, `WorkflowEntrypoint`, `export type`, `abstract` base classes), Workers without Durable Objects, and helper modules that are not a Worker entrypoint are ignored. When a Wrangler config specifies `main`, only that entrypoint file is checked; without a Wrangler `main`, a file is treated as a Worker entrypoint when it has a non-Durable-Object default export or exports a `WorkerEntrypoint`.

## `workflow-await-promises`

_Category: `opinionated-cf` (opt-in)_

**What it catches:** Promises that Workflow code neither awaits nor returns, including promises created inside a `step.do()` callback.

**Why:** A notification step can finish before its webhook request fails. The Workflow then records the step as successful and skips it on replay. Awaiting the request lets the step retry a network failure.

The rule covers `WorkflowEntrypoint` methods, functions taking a `WorkflowStep`, local helpers they call, and `step.do()` callbacks.

```ts
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from 'cloudflare:workers';

export class OrderWorkflow extends WorkflowEntrypoint<Env, OrderPayload> {
  async run(event: WorkflowEvent<OrderPayload>, step: WorkflowStep) {
    const [customer, inventory] = await Promise.all([
      step.do(
        'load-customer',
        { retries: { limit: 3, delay: '5 seconds' } },
        async () => fetch('https://example.com/customer')
      ),
      step.do(
        'check-inventory',
        { retries: { limit: 3, delay: '5 seconds' } },
        async () => fetch('https://example.com/inventory')
      ),
    ]);

    return { customer, inventory };
  }
}
```

The rule rejects unawaited promises left as statements, discarded with `void`, stored in variables or arrays (`items.map(async ...)`, `tasks.push(...)`) that are never awaited or returned, or produced by async callbacks passed to `Array.prototype.forEach()`:

```ts
await step.do('notify', async () => {
  fetch('https://example.com/webhook'); // rejected
});

void step.sleep('pause', '10 seconds'); // rejected
```

Awaited promise combinators (`Promise.all`, `Promise.allSettled`, `Promise.race`, `Promise.any`), `for...of` loops that `await` each element, `for await...of`, returned promises, and synchronous calls are accepted.

**Analysis limits:** Because Oxlint JS plugins do not have access to the TypeScript type checker, this rule does not treat arbitrary calls as async. It tracks promises from `WorkflowStep` methods (`step.do`, `step.sleep`, `step.sleepUntil`, `step.waitForEvent`), `Promise.*`, `new Promise(...)`, `.then()`/`.catch()`/`.finally()`, `fetch()`, `crypto.subtle.*()`, dynamic `import()`, local `async` functions and methods, functions or variables annotated with `Promise<...>` in the same file, and promise arrays built from them. Calls to unannotated imported functions or external service bindings cannot be proven async without type information, and conditional control-flow paths are not evaluated at runtime.

## `no-zero-retries`

_Category: `opinionated-cf` (opt-in)_

**What it catches:** `retries.limit: 0` on a Workflow `step.do()` call.

**Why:** With no retries, a brief network outage can fail a step on the first attempt. A retry can recover without manual intervention. For a payment, send the same idempotency key on every attempt so the provider can recognize a charge that succeeded before the connection dropped.

```ts
await step.do(
  'charge-card',
  { retries: { limit: 0, delay: '5 seconds' } }, // rejected
  async () => chargeCard(event.payload)
);
```

Calling `step.do()` without options, without a `retries` field, or with a positive `retries.limit` (including `Infinity`) is accepted:

```ts
await step.do('charge-card', async () => chargeCard(event.payload));
await step.do(
  'notify-customer',
  { retries: { limit: 3, delay: '5 seconds' } },
  async () => sendReceipt(event.payload)
);
```

Local `const` config objects and object spreads are followed so `{ retries: { ...base, limit: 0 } }` is also caught. Non-retry step APIs (`step.sleep()`, `step.sleepUntil()`, `step.waitForEvent()`) and unrelated `.do()` methods are ignored.

## `require-hono`

_Category: `opinionated-cf` (opt-in)_

**What it catches:** Worker HTTP entrypoints that handle inbound `fetch` requests without routing them through [Hono](https://hono.dev/).

**Why:** When a route starts returning 403s, the first question is often which middleware rejected the request. Using Hono across Workers gives anyone on call the same way to trace a request from the route to its handler.

Raw Worker `fetch` handlers on a default export object or a `WorkerEntrypoint` subclass are rejected:

```ts
export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return new Response('ok');
    }

    return new Response('Not found', { status: 404 });
  },
} satisfies ExportedHandler<Env>;
```

```ts
import { WorkerEntrypoint } from 'cloudflare:workers';

export default class ApiWorker extends WorkerEntrypoint<Env> {
  override fetch(request: Request) {
    return new Response('ok'); // rejected
  }
}
```

Export a Hono app directly, bind `fetch` to `app.fetch`, or delegate inbound requests directly to `app.fetch` in mixed Workers and `WorkerEntrypoint` classes:

```ts
import { Hono } from 'hono';

const app = new Hono<{ Bindings: Env }>();

app.get('/health', (c) => c.text('ok'));

export default app;
```

```ts
import { Hono } from 'hono';

const app = new Hono<{ Bindings: Env }>();

app.get('/health', (c) => c.text('ok'));

export default {
  fetch: app.fetch,
  async scheduled(controller: ScheduledController, env: Env) {
    // non-HTTP handler
  },
} satisfies ExportedHandler<Env>;
```

```ts
import { WorkerEntrypoint } from 'cloudflare:workers';
import { Hono } from 'hono';

const app = new Hono<{ Bindings: Env }>();

app.get('/health', (c) => c.text('ok'));

export default class ApiWorker extends WorkerEntrypoint<Env> {
  override fetch(request: Request) {
    return app.fetch(request, this.env, this.ctx);
  }
}
```

The rule checks for an actual `Hono` instance constructed from `hono` or `hono/*` (including fluent method chains, local subclasses, local factories, and relative-module exports), not merely an unused import or an arbitrary object with a `fetch` method. Durable Object `fetch()` methods, outbound `fetch()` calls, RPC-only `WorkerEntrypoint` classes, non-HTTP handlers (`queue`, `scheduled`, `tail`, `email`), and non-entrypoint helper or test files are ignored.

**Analysis limits:** When a nearby `wrangler.jsonc`, `wrangler.json`, or `wrangler.toml` declares `main`, only that entrypoint file is checked. Without a Wrangler `main`, test files (`*.test.*`, `*.spec.*`, `test/`, `tests/`, `__tests__/`, `__mocks__/`) are skipped, while a non-test file with an `export default { fetch(...) {} }` object is treated as a Worker entrypoint. Hono apps constructed inside external packages or re-exported verbatim through `export { default } from '...'` cannot be verified without cross-package type information, and reassigned variables are conservatively rejected.

## `service-worker-layout`

_Category: `opinionated-cf` (opt-in)_

**What it catches:** Workers at the repository root, Workers nested inside other Workers, and services without sibling Worker directories.

**Why:** When billing events stop flowing, `apps/billing/events/wrangler.jsonc` tells you which Worker to deploy. Keeping `api/` and `events/` side by side makes it clear that a fix to the event consumer doesn't require deploying the API.

The rule discovers Workers through `wrangler.jsonc`, `wrangler.json`, or `wrangler.toml`, excluding Pages-only configs with `pages_build_output_dir` and no `main`:

- Each service should have multiple Workers, each in its own sibling directory.
- Workers must not live at the repository root or be nested inside another Worker directory.
- In a multi-service monorepo, each service should have its own directory grouping its Worker folders, for example:

```text
apps/
  billing/
    api/wrangler.jsonc
    events/wrangler.jsonc
  orders/
    api/wrangler.jsonc
    events/wrangler.jsonc
```

The parent folder name (`apps`, `services`, `domains`, or the repository root itself) is not hardcoded, and a single service is valid in both single-service repositories (such as `api/` and `events/`, or `workers/api/` and `workers/events/`) and monorepos that currently contain one service. Non-Worker directories and deeply nested source files inside a Worker do not count as extra Workers. Each offending Worker is reported once on its entrypoint file.

### Options

```json
{
  "durability/service-worker-layout": [
    "error",
    {
      "roots": ["apps"],
      "mode": "auto"
    }
  ]
}
```

- `roots` (`string[]`, optional): directories relative to the lint working directory to scan for Workers. Defaults to the working directory. Set this when a monorepo also has standalone non-service Workers (such as a docs site) outside the service directories.
- `mode` (`"auto" | "single-service" | "multi-service"`, default `"auto"`):
  - `"auto"`: treats Workers sharing a single parent directory as a single-service repository and Workers across multiple parent directories as a multi-service repository.
  - `"single-service"`: requires all discovered Workers in a root to share one service directory with at least two Workers.
  - `"multi-service"`: requires every Worker to live inside a service directory grouping its Workers (`<root>/<service>/<worker>`), rejecting flat `<root>/<worker>` layouts even when every service only has one Worker.

## `no-nested-steps`

_Category: `workflows` (opt-in, `error`)_

**What it catches:** Calls to `step.do()`, `step.sleep()`, `step.sleepUntil()` or `step.waitForEvent()` inside a `step.do()` callback, including through local helpers.

**Why:** The runtime needs to track and retry each step independently. Nesting a sleep inside a step ties the pause to a callback that can retry or be skipped on replay. Put the sleep between steps in `run()` so the Workflow can resume at the pause.

```ts
await step.do('outer', async () => {
  await step.sleep('pause', '5 seconds'); // rejected
  await step.do('inner', async () => 'work'); // rejected
});
```

Run steps sequentially or in parallel at the top level of `run()` instead:

```ts
const first = await step.do('first', async () => 'work');
await step.sleep('pause', '5 seconds');
await step.do('second', async () => first);
```

## `no-step-outer-mutation`

_Category: `workflows` (opt-in, `error`)_

**What it catches:** A `step.do()` callback that changes state defined outside it.

**Why:** On replay, a completed step returns its saved result without running the callback again. If the callback pushed an ID into `processed`, the rebuilt array will be missing that ID. Return the ID and update the array in `run()`.

The rule checks assignments, updates (`++` and `--`), `delete`, mutating collection methods (`push`, `splice`, `sort`, `set`, `add`, `delete`, `clear`, etc.) and `Object.assign()` on captured variables, module-level state, `this` fields and callback-local aliases.

```ts
const processed: string[] = [];

await step.do('process-item', async () => {
  processed.push(event.payload.id); // rejected
});
```

Return values from `step.do()` and update outer state outside the callback instead (mutating callback-local variables and calling `this.env` / `env` bindings are allowed):

```ts
const processed: string[] = [];

const item = await step.do('process-item', async () => {
  const localNotes: string[] = [];
  localNotes.push(event.payload.id);
  return localNotes;
});

processed.push(...item);
```

When `no-workflow-event-mutation` is also enabled, mutations on the workflow `event` are reported only by `no-workflow-event-mutation`.

## `no-workflow-event-mutation`

_Category: `workflows` (opt-in, `error`)_

**What it catches:** Changes to the Workflow `event`, `event.payload` or references obtained by aliasing or destructuring them, inside or outside `step.do()`.

**Why:** The event is the original input to the run. If a payment step changes `event.payload.status` to `'paid'`, later code can see `'paid'` on the first run and the original status on replay. Keep the input intact and use the step result for the new status.

```ts
event.payload.status = 'paid'; // rejected

const { payload } = event;
payload.tags.push('processed'); // rejected
```

Reading properties, reassigning a separate `let` copy of a primitive field, and cloning before modifying are accepted:

```ts
const updatedPayload = {
  ...event.payload,
  status: 'paid',
  tags: [...event.payload.tags, 'processed'],
};
```

## `no-nondeterminism-outside-step`

_Category: `workflows` (opt-in, `error`)_

**What it catches:** Reading the current time or generating random values outside `step.do()` in Workflow code.

**Why:** A resumed Workflow runs top-level code again. A new timestamp can take a different branch, and a new token can invalidate a link you already sent. Capture the value in a step so replay uses the saved result.

The rule checks `Date.now()`, zero-argument `new Date()`, `Date()`, `performance.now()`, `Temporal.Now.*()`, `Math.random()`, `crypto.randomUUID()`, `crypto.getRandomValues()`, `crypto.randomBytes()`, `crypto.randomInt()`, `crypto.randomFill*()`, and random ID helpers imported from `node:crypto`, `uuid`, or `nanoid` outside `step.do()` callbacks.

```ts
const startedAt = Date.now(); // rejected
const token = crypto.randomUUID(); // rejected
```

Deterministic dates (`new Date(event.timestamp)`, `new Date('2025-01-01T00:00:00Z')`, `new Date(1700000000000)`, `Date.parse()`, `Date.UTC()`) and nondeterminism inside `step.do()` are accepted:

```ts
const startedAt = new Date(event.timestamp);
const token = await step.do('create-token', async () => crypto.randomUUID());
```

When `deterministic-step-name` is also enabled, nondeterministic expressions inside step name arguments are reported only by `deterministic-step-name`.

## `deterministic-step-name`

_Category: `workflows` (opt-in, `error`)_

**What it catches:** Names for `step.do()`, `step.sleep()`, `step.sleepUntil()` and `step.waitForEvent()` that depend on the current time or randomness, directly or through top-level variables.

**Why:** The runtime uses the step name to find a saved result. A fresh timestamp in a charge step's name can turn a replay into a second charge attempt. Use a stable identifier such as the order ID.

```ts
await step.do(`charge-${Date.now()}`, async () => 'ok'); // rejected

const id = crypto.randomUUID();
await step.sleep(`wait-${id}`, '5 seconds'); // rejected
```

Static names and stable dynamic names (such as `event.payload.*`, loop indices, deterministic dates, or IDs returned by an earlier `await step.do(...)`) are accepted:

```ts
await step.do(`charge-${event.payload.orderId}`, async () => 'ok');

const generatedId = await step.do('generate-id', async () =>
  crypto.randomUUID()
);
await step.do(`dispatch-${generatedId}`, async () => 'sent');
```

## `no-unsafe-promise-race`

_Category: `workflows` (opt-in, `error`)_

**What it catches:** `Promise.race()` and `Promise.any()` in Workflow code outside a `step.do()` callback.

**Why:** A request can beat a timeout on the first run but lose on replay. Racing ordinary requests inside a single step lets the Workflow save the winner and reuse it on replay.

```ts
await Promise.race([
  step.do('work', async () => 'ok'),
  step.sleep('timeout', '10 seconds'),
]); // rejected
```

`Promise.all()` and `Promise.allSettled()` at the workflow level and `Promise.race()` / `Promise.any()` inside `step.do()` callbacks are accepted:

```ts
await Promise.all([
  step.do('charge', async () => 'charged'),
  step.do('reserve', async () => 'reserved'),
]);

const fastest = await step.do('fetch-fastest', async () =>
  Promise.race([fetch('https://a.example'), fetch('https://b.example')])
);
```

## `await-workflow-steps`

_Category: `workflows` (opt-in, `error`)_

**What it catches:** Step promises that the Workflow neither awaits nor returns, including bare calls, `void`, unawaited combinators and unconsumed variables or mapped arrays.

**Why:** Without `await`, the Workflow can start shipping an order while the charge is still pending. Await the charge before scheduling the shipment.

```ts
step.do('charge', async () => 'done'); // rejected
void step.sleep('pause', '10 seconds'); // rejected
```

Awaited `Promise.all()` / `Promise.allSettled()`, variables awaited later, and non-step promises are accepted (non-step promises are checked by `workflow-await-promises` in `opinionated-cf`):

```ts
const first = step.do('first', async () => 1);
const second = step.do('second', async () => 2);
await Promise.all([first, second]);
```

## `no-console-outside-step`

_Category: `workflows` (opt-in, `warn`)_

**What it catches:** `console.*()` calls in Workflow code outside `step.do()` callbacks. This rule emits a warning.

**Why:** A single order can produce several “starting workflow” lines as the run resumes. During an incident, that can look like duplicate orders. Logging inside a step ties the message to an actual attempt, which can itself be retried.

```ts
console.log('starting workflow'); // warning

await step.do('start', async () => {
  console.log('running step'); // accepted
});
```

Logging inside `step.do()` callbacks and outside workflow code is accepted.
