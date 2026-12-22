---
title: Lint rules
description: Catch Durable Object alarm, storage, migration, and transform mistakes before they reach production with the @durability/lint Oxlint plugin.
---

Install `@durability/lint` as an Oxlint JavaScript plugin (Oxlint 1.73.0 or newer). The [rule reference](/reference/lint/) explains what each rule catches and why it matters, including [how one Durable Object class per Worker limits the impact of a hotfix](/reference/lint/#one-durable-object-per-worker).

```sh
npm install --save-dev oxlint @durability/lint
```

Create `oxlint.config.ts` at the project root:

```ts
import { durability } from '@durability/lint';

export default durability();
```

Run `oxlint` to check the core rules as errors. The [Workflows and architecture checks](#opt-in-categories) are off by default.

## When should you use it?

Use `@durability/lint` in any Worker that uses Durability or writes Durable Object storage directly. Its rules catch mistakes that compile, pass ordinary tests, and only fail after an eviction, a deploy, or a reset: a lost alarm retry, a write dropped after a response, or a schema created outside its migration history. These are the core rules; two [opt-in categories](#opt-in-categories) add Workflows and architecture checks.

| Rule                                                                                      | Catches                                                                           |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| [`alarm-runner-only`](/reference/lint/#alarm-runner-only)                                 | An `alarm()` that does more than delegate to the object's Durability helper       |
| [`no-alarm-changes-in-alarm-handler`](/reference/lint/#no-alarm-changes-in-alarm-handler) | `setAlarm()` or `deleteAlarm()` inside `alarm()`, which replaces its retry        |
| [`no-alarm-changes-in-constructor`](/reference/lint/#no-alarm-changes-in-constructor)     | Alarm changes or Durability scheduling in a constructor, which runs on every load |
| [`no-deferred-storage-writes`](/reference/lint/#no-deferred-storage-writes)               | Storage writes in work the request does not await                                 |
| [`no-wait-until-in-durable-object`](/reference/lint/#no-wait-until-in-durable-object)     | `waitUntil()` on Durable Object state, which does not make work durable           |
| [`transaction-sync-callback`](/reference/lint/#transaction-sync-callback)                 | An async callback passed to `transactionSync()`                                   |
| [`no-delete-all-in-transaction`](/reference/lint/#no-delete-all-in-transaction)           | `deleteAll()` inside a transaction                                                |
| [`abort-after-sync`](/reference/lint/#abort-after-sync)                                   | `ctx.abort()` before pending writes are flushed with `storage.sync()`             |
| [`durability-migrations-only`](/reference/lint/#durability-migrations-only)               | Static `CREATE TABLE` outside a `DurableMigrations` list                          |
| [`transform-next-once`](/reference/lint/#transform-next-once)                             | A transform handler that calls `next` from more than one place                    |

## Example

With the default config, Oxlint flags the following mistakes:

```ts
import { DurableObject } from 'cloudflare:workers';
import { DurabilityAlarms } from 'durability';

export class Subscription extends DurableObject<Env> {
  private readonly alarms = new DurabilityAlarms({
    context: this.ctx,
    handlers: { renew: async () => this.renew() },
  });

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // no-alarm-changes-in-constructor: runs on every load and keeps
    // replacing the pending renewal, so it may never fire.
    void this.alarms.renew(Date.now() + 30 * 86_400_000);
  }

  async alarm(info?: AlarmInvocationInfo) {
    await this.alarms.alarm(info);
    // alarm-runner-only and no-alarm-changes-in-alarm-handler: overwrites the
    // alarm Durability manages and replaces its retry after a failure.
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
  }

  render(job: Job) {
    // no-wait-until-in-durable-object: a reset can interrupt this work.
    this.ctx.waitUntil(
      (async () => {
        const result = await this.env.RENDERER.render(job);
        // no-deferred-storage-writes: the response has already gone out, and
        // this write is lost if the object resets first.
        await this.ctx.storage.put('result', result);
      })()
    );
  }
}
```

The fixed object schedules from the request that creates the work, delegates `alarm()`, and awaits the write:

```ts
export class Subscription extends DurableObject<Env> {
  private readonly alarms = new DurabilityAlarms({
    context: this.ctx,
    handlers: { renew: async () => this.renew() },
  });

  subscribe(at: number) {
    return this.alarms.renew(at);
  }

  alarm(info?: AlarmInvocationInfo) {
    return this.alarms.alarm(info);
  }

  async render(job: Job) {
    const result = await this.env.RENDERER.render(job);
    await this.ctx.storage.put('result', result);
  }
}
```

**Expected behavior:** `oxlint` reports each mistake under its `durability/<rule>` name and accepts the fixed version.

## Why does it exist?

Durable Objects have one alarm per object, a constructor that runs on every load, and an output gate that only covers writes issued before a response. Mistakes against those rules work in development and in most tests, and surface only when the runtime evicts, redeploys, or resets the object: a failed renewal is never retried, a constructor keeps pushing a reminder into the future, or a result the caller was told about is gone.

**What the rules check:**

- **Called functions are followed:** rules that check what runs in a constructor, `alarm()`, or a transaction callback follow methods called through `this`, function-valued fields, and functions declared in the same file, through any number of calls, and report the call written in that place.
- **Aliases are recognized:** helpers imported from `durability` under another name or through a namespace import are still found.
- **Conservative where it matters:** `transform-next-once` rejects two `next` call sites even in exclusive branches, because a later edit can make both run.

**Where the checks stop:**

- **No type information:** Oxlint plugins do not receive TypeScript types, so storage is recognized by receiver names like `storage`, `ctx`, and `state`.
- **Same-file analysis:** inherited methods, functions imported from another file, and functions passed around as values are not followed.
- **Static SQL only:** `durability-migrations-only` checks string literals and static templates; SQL built from variables is ignored.

## Opt-in categories

- [`opinionated-cf`](/reference/lint/#opinionated-cf-opt-in) includes conventions for readability, like [using Hono for HTTP routes](/reference/lint/#require-hono), and for production operations, like [deploying Durable Object classes independently](/reference/lint/#one-durable-object-per-worker).
- [`workflows`](/reference/lint/#workflows-opt-in) checks step execution and replay, including step names, mutations and nondeterministic code.

Enable both alongside the core rules with `durability({ all: true })`, or select a group with `durability({ workflows: true })` or `durability({ opinionatedCf: true })`. Overlapping checks report each issue once. `no-console-outside-step` is a warning. All other rules are errors.

## Related

[Storage & migrations](/storage/) explains the migration lists `durability-migrations-only` enforces, and [RPC transforms](/transforms/) explains the handlers `transform-next-once` checks.
