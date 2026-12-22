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
- `durability({ all: true })` enables every group. Explicit group settings take precedence, so `durability({ all: true, opinionatedCf: false })` skips the architecture checks.
- `durability({ core: false, workflows: true })` enables only the Workflows rules.

The helper returns a regular Oxlint config. Extend it to change individual rules without changing the preset:

```ts
import { durability } from '@durability/lint';
import { defineConfig } from 'oxlint';

export default defineConfig({
  extends: [durability({ all: true })],
  rules: {
    'durability/service-worker-layout': 'off',
  },
});
```

## Categories

### `opinionated-cf` (opt-in)

The `opinionated-cf` category groups optional rules for Cloudflare Workers, Durable Objects, and Workflows architecture preferences. These rules reflect team conventions rather than platform requirements, so they are opt-in and leave existing defaults unchanged:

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

`ctx.abort()` resets the Durable Object before its pending storage writes are flushed, and those writes are discarded. That includes `put()`, `delete()`, `setAlarm()`, `deleteAlarm()`, synchronous `kv` and SQL writes, `transactionSync()`, and `put()` calls that were awaited, because awaiting a write does not wait for it to be flushed. Awaiting a storage read or yielding a microtask does not flush writes either. Every `abort()` on a `ctx` or `state` receiver, including private fields such as `this.#ctx`, must come after a statement that awaits that object's `storage.sync()`, or awaits a [called function](#called-functions) whose last statement does, with only synchronous code that does not write to storage in between:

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

A class holding a `Durability`, `DurabilityAlarms`, `DurabilityFanout`, or `DurabilityScheduler` instance must delegate its alarm method directly to that instance's alarm handler. Additional alarm work can replace or delay the single Durable Object alarm that durability owns.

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

A failing `alarm()` is retried with backoff. Calling `setAlarm()` or `deleteAlarm()` inside the handler replaces that retry: an error thrown afterwards is not retried before the new alarm time, an earlier alarm reruns the handler as a fresh alarm with no backoff and no retry limit, and after `deleteAlarm()` the failed run never happens again. Every `setAlarm()` and `deleteAlarm()` call inside an `alarm` method or class field is rejected, including calls on a transaction handle. Schedule follow-up work through durability instead:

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

The constructor runs every time the object is loaded: after an eviction, a deploy or a reset, and to deliver an alarm. A Durable Object has one alarm, so a constructor that calls `setAlarm()` or `deleteAlarm()` replaces or removes whatever was pending, such as the retry of a failed run or the alarm durability scheduled, on every load. Scheduling through durability there repeats the work on every load too: it moves the object's alarm, and a named alarm or schedule set there replaces its pending occurrence each time, so it may never fire.

The rule rejects, in a constructor and in instance field initializers:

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

`deleteAll()` cannot be part of a transaction. Inside `transaction()`, through `ctx.storage` or the transaction handle, it rejects with `Cannot call deleteAll() within a transaction`. Inside `transactionSync()` it runs immediately, outside the transaction: the call fails with an internal error, but the data, the alarm and the SQL tables stay deleted even when the callback throws. The rule rejects `deleteAll()` anywhere inside a `transaction()` or `transactionSync()` callback. Call it before or after the transaction:

```ts
await this.ctx.storage.deleteAll();
await this.ctx.storage.transaction(async (txn) => {
  await txn.put('state', 'empty');
});
```

A `deleteAll()` reached through a [function called in the callback](#called-functions) is rejected too. Writing after `deleteAll()` outside a transaction works. SQLite-backed objects lose their tables, so recreate the schema before inserting again.

## `no-deferred-storage-writes`

The output gate holds a response until the storage writes issued before it are stored. A write that starts later, in work the request does not await, is not covered: the caller is told the request succeeded, and the write is lost if the object resets first, for example during a deploy or an eviction. The rule rejects storage writes (`put()`, `delete()`, `deleteAll()`, `setAlarm()`, `deleteAlarm()`, `transaction()`, `transactionSync()`, `kv.put()`, `kv.delete()` and `sql.exec()` other than a static `SELECT`) in:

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

A write issued before the request returns is held by the output gate even when it is not awaited, so `void this.ctx.storage.put('job', job)` and `this.ctx.waitUntil(this.ctx.storage.put('job', job))` are accepted. Await the work, or store what is needed before responding and finish the work from an alarm. Best-effort writes that may be lost can be exempted with an `oxlint-disable-next-line` comment. Storage is recognised by a receiver named `storage`. [Called functions](#called-functions) are followed: a call from deferred work to a function that writes is rejected, and so is a dropped call, such as `void this.save()`, to an async function that writes after an await.

## `no-wait-until-in-durable-object`

In a Worker, `ctx.waitUntil()` lets work continue after the response. In a Durable Object, `waitUntil()` on the object's state does not make that work durable. The [Durable Object state reference](https://developers.cloudflare.com/durable-objects/api/state/#waituntil) says it is available "for API compatibility with Workers Runtime APIs", and:

> A promise passed to `waitUntil` prevents eviction until it settles or for up to 15 minutes, whichever comes first. This lets work continue after the client disconnects. It does not affect when a request or RPC completes.

The [Workers context reference](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil) adds: "Do not use `waitUntil()` to keep a Durable Object alive during normal request or RPC handling." While the promise is pending the object stays in memory and cannot hibernate, but nothing retries the work: it is lost if the object is evicted after that limit, reset by a deploy or `ctx.abort()`, or crashes. Before the `durable_object_io_tasks_prevent_eviction` compatibility flag, on by default from compatibility date 2026-10-01, a pending `waitUntil()` did not prevent eviction at all.

The rule rejects `waitUntil()` on a `ctx` or `state` receiver, including fields such as `this.ctx` and `this.#state`, inside a Durable Object class: one that extends `DurableObject` from `cloudflare:workers`, under any local name or through a namespace import, or one that holds a durability helper, as `alarm-runner-only` recognises. Await the work, or store it and finish it from an alarm, for example with a durable operation:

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

A call to a [function declared outside the class](#called-functions) that calls `waitUntil()` on a `ctx` or `state` receiver, such as `sendLater(this.ctx, job)`, is rejected at the call. `waitUntil()` in module Worker handlers, `WorkerEntrypoint` classes and other classes, and on other receivers, is accepted. There is no autofix: removing `waitUntil()` changes when the object can hibernate or be evicted. Best-effort work that may be lost can be exempted with an `oxlint-disable-next-line` comment.

## `transaction-sync-callback`

`transactionSync()` commits when its callback returns. An async callback returns at its first `await`: the statements before it are committed, the rest run outside the transaction, and a later error rolls nothing back. The rule rejects an `async` function passed to `transactionSync()`, including a method passed by reference such as `transactionSync(this.reset)`. It also follows the [functions the callback calls](#called-functions) and rejects a call that leads to an async function writing to storage after an await, since those writes land outside the transaction.

```ts
this.ctx.storage.transactionSync(() => {
  this.ctx.storage.sql.exec('UPDATE jobs SET state = ?', 'done');
});
```

## `transform-next-once`

Each transform handler may contain one call site for its `next` function. Multiple call sites are rejected conservatively, even when they appear in mutually exclusive branches, because later edits can make both paths execute. A single call site may still execute repeatedly when placed in a loop or repeatedly invoked callback, so intentional retry transforms remain the author's responsibility.

```ts
const invalid = defineTransform().caller((_options) => async ({ next }) => {
  await next();
  return next();
});
```

Caller and callee handlers are checked separately. The rule supports inline context-style access such as `transformContext.next()`, renamed destructured bindings such as `{ next: proceed }`, simple aliases, and calls from nested closures. Unrelated bindings that shadow the transform's `next` function are ignored. Because Oxlint plugins do not receive TypeScript type information, separately declared handlers are recognized by a destructured `next` property in their first parameter.

## `durability-migrations-only`

Every static `CREATE TABLE`, `CREATE TEMP TABLE`, or `CREATE TEMPORARY TABLE` statement must live in a migration list typed with `DurableMigrations`. Keywords are matched case-insensitively across whitespace. The rule supports explicit annotations, `satisfies`, and aliased type imports from `durability` or `@durability/storage`.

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

A Worker may export at most one concrete Durable Object class under this rule. It can still serve many instances and bind to classes defined in other Workers.

**Why:** A hotfix deploys the entire Worker. If you export both `BillingObject` and `InvoiceObject`, an immediate billing fix can interrupt active invoice objects too. Separate Workers let you deploy or roll back billing alone. Cloudflare [supports grouping related classes](https://developers.cloudflare.com/durable-objects/best-practices/architecture-guidance/#split-workers-by-class-family); this stricter convention is useful when you need to update them independently.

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

Promises created inside Cloudflare Workflow code (`WorkflowEntrypoint` methods, functions taking a `WorkflowStep`, local helpers called by them, and `step.do()` callbacks) should be awaited so background work does not outlive a step or workflow run.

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

A transient failure can end a step on its first attempt if retries are disabled. Make side effects safe to repeat before retrying them: for example, pass a stable idempotency key to a payment provider that deduplicates charges. The rule rejects `retries.limit: 0` on Cloudflare Workflow `step.do()` calls:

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

Requires Worker HTTP entrypoints to route inbound `fetch` requests through [Hono](https://hono.dev/). Using the same router across Workers makes it easier to trace which middleware runs before a handler. The rule checks the router, not whether a particular middleware is installed.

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

Keeping each Worker in a sibling directory makes it clear which code and Wrangler configuration to deploy together. The rule discovers Workers through `wrangler.jsonc`, `wrangler.json`, or `wrangler.toml`, excluding Pages-only configs with `pages_build_output_dir` and no `main`:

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

Rejects calling any workflow step API (`step.do()`, `step.sleep()`, `step.sleepUntil()`, `step.waitForEvent()`) inside a `step.do()` callback, including through local helper functions called from inside `step.do()`.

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

Workflow steps are memoized and skipped on replay, so mutating state captured from outside a `step.do()` callback is lost when the workflow resumes. Rejects assignments, updates (`++`/`--`), `delete`, mutating collection methods (`push`, `splice`, `sort`, `set`, `add`, `delete`, `clear`, etc.), and `Object.assign()` on captured variables, module-level state, `this` fields, and callback-local aliases of captured objects.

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

Rejects mutating the workflow `event` parameter, `event.payload`, or aliases and destructured references derived from them (both inside and outside `step.do()`).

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

Top-level workflow code outside `step.do()` replays on resume. Rejects `Date.now()`, zero-argument `new Date()`, `Date()`, `performance.now()`, `Temporal.Now.*()`, `Math.random()`, `crypto.randomUUID()`, `crypto.getRandomValues()`, `crypto.randomBytes()`, `crypto.randomInt()`, `crypto.randomFill*()`, and random ID helpers imported from `node:crypto`, `uuid`, or `nanoid` outside `step.do()` callbacks.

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

Step names passed to `step.do()`, `step.sleep()`, `step.sleepUntil()`, and `step.waitForEvent()` act as memoization keys across replays. Names constructed from non-deterministic time/randomness APIs or top-level variables derived from them are rejected:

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

Rejects `Promise.race()` and `Promise.any()` in workflow code outside a `step.do()` callback because winner selection is non-deterministic across replays:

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

Rejects dangling workflow step promises (`step.do()`, `step.sleep()`, `step.sleepUntil()`, `step.waitForEvent()`), including bare calls, `void`, unawaited combinators containing step promises, and variables or mapped arrays of step promises that are never awaited or returned:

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

Warns on `console.*()` calls outside `step.do()` callbacks, where workflow replay produces duplicate log output:

```ts
console.log('starting workflow'); // warning

await step.do('start', async () => {
  console.log('running step'); // accepted
});
```

Logging inside `step.do()` callbacks and outside workflow code is accepted.
