---
title: Lint rules
description: Catch Durable Object alarm, storage, migration, and transform mistakes before they reach production with the @durability/lint Oxlint plugin.
---

Install `@durability/lint` as an Oxlint JavaScript plugin (Oxlint 1.73.0 or newer). Every rule's exact scope, the patterns it accepts, and its limits are in the [lint rules reference](/reference/lint/).

```sh
npm install --save-dev oxlint @durability/lint
```

Create `oxlint.config.ts` at the project root:

```ts
import { durability } from '@durability/lint';

export default durability();
```

Run `oxlint` to check the core rules as errors. The [Workflows and architecture checks](#opt-in-categories) are off by default. See [why one Durable Object class per Worker can help during a hotfix](#why-one-durable-object-class-per-worker).

## When should you use it?

Use `@durability/lint` in Workers that use Durability or write Durable Object storage directly. The core rules focus on failures that are hard to reproduce in a test that runs once on a warm object.

| Core rule                                                                                 | What can go wrong                                                                                     |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [`alarm-runner-only`](/reference/lint/#alarm-runner-only)                                 | Extra work in `alarm()` can throw before the scheduler gets a chance to run any due jobs.             |
| [`no-alarm-changes-in-alarm-handler`](/reference/lint/#no-alarm-changes-in-alarm-handler) | Replacing or deleting the alarm can prevent a failed run from getting its scheduled retry.            |
| [`no-alarm-changes-in-constructor`](/reference/lint/#no-alarm-changes-in-constructor)     | Each reload can push the same reminder further into the future, so it never fires.                    |
| [`no-deferred-storage-writes`](/reference/lint/#no-deferred-storage-writes)               | A reset after the response but before a deferred write can lose a job the caller thinks you accepted. |
| [`no-wait-until-in-durable-object`](/reference/lint/#no-wait-until-in-durable-object)     | `waitUntil()` can keep work running after a disconnect, but nothing retries it after a reset.         |
| [`transaction-sync-callback`](/reference/lint/#transaction-sync-callback)                 | A debit before the first `await` can commit even if the credit after it fails.                        |
| [`no-delete-all-in-transaction`](/reference/lint/#no-delete-all-in-transaction)           | A transaction cannot roll back `deleteAll()`. Keep it outside the transaction.                        |
| [`abort-after-sync`](/reference/lint/#abort-after-sync)                                   | `ctx.abort()` can discard pending writes. Await `storage.sync()` first.                               |
| [`durability-migrations-only`](/reference/lint/#durability-migrations-only)               | A table created outside migration history can collide with a later migration that tries to create it. |
| [`transform-next-once`](/reference/lint/#transform-next-once)                             | Two calls to `next()` can send the same RPC twice, even if the caller only sees one result.           |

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
- **Deliberate exceptions:** a best-effort write that may be lost can be exempted with an `oxlint-disable-next-line` comment.

## Opt-in categories

Both presets are off by default. The `opinionated-cf` rules are team conventions. The `workflows` rules check for mistakes that can change what a Workflow does when it resumes.

### Why one Durable Object class per Worker?

Checkout is failing. You've found the bug in `Cart` and have a fix ready. But the same Worker also exports `ChatRoom`, with thousands of people connected over WebSockets. **Can you deploy the cart fix without interrupting chat?**

Cloudflare deploys the Worker, not the individual class. An immediate update can reset active objects of **both** classes, disconnecting chat clients even though you didn't change a line of chat code. By default, [Cloudflare defers code updates](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/) to give objects time to hibernate, but a busy room can still reset when the delay expires.

Put `Cart` and `ChatRoom` in separate Workers and you can deploy just the cart fix. Active carts can still reset, but that deployment won't reset any chat rooms. An API Worker can call both through bindings without exporting either class.

That's why [`one-durable-object-per-worker`](/reference/lint/#one-durable-object-per-worker) limits each Worker to one exported Durable Object **class**. It doesn't limit how many instances you can run or how many other classes you can call.

The tradeoff is another Worker to configure and deploy. If the Workers call each other, [keep their RPC contracts compatible across versions](/tenet/safe-rollouts/). If you always deploy and roll back two classes together, [grouping them in one Worker](https://developers.cloudflare.com/durable-objects/best-practices/architecture-guidance/#split-workers-by-class-family) can be reasonable. Disable this rule for that Worker.

### Other team conventions

- [`service-worker-layout`](/reference/lint/#service-worker-layout): During the same incident, `checkout/api/` and `checkout/cart/` put each Worker's Wrangler config next to its code. You can see which one to deploy. Skip this rule for a standalone Worker rather than creating a second one just to satisfy lint.
- [`require-hono`](/reference/lint/#require-hono): A common HTTP router gives responders a familiar place to find a route and its middleware. Hono is a convention, not a platform requirement. Leave the rule off if your team uses a different router.
- [`workflow-await-promises`](/reference/lint/#workflow-await-promises): A step can report success before a webhook request fails. Await the request inside the step so the failure reaches the retry policy. This checks more than just promises returned by step APIs.
- [`no-zero-retries`](/reference/lint/#no-zero-retries): With retries disabled, a brief outage can permanently fail a step. Before enabling retries for a payment, make sure the receiver deduplicates attempts with the same idempotency key.

### Why replay changes the rules

When a Workflow resumes, `run()` can execute again while completed steps return their saved results. Ask **what would happen if this line ran twice, or if the callback didn't run again at all?**

| Workflow rule                                                                       | What to watch for                                                                                                                   |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| [`no-nested-steps`](/reference/lint/#no-nested-steps)                               | A step callback can be skipped on replay. Keep each step in `run()` so it has its own place in the sequence.                        |
| [`no-step-outer-mutation`](/reference/lint/#no-step-outer-mutation)                 | A completed step returns its saved result on replay, but it won't repeat a `push()` into an outer array. Return the value instead.  |
| [`no-workflow-event-mutation`](/reference/lint/#no-workflow-event-mutation)         | An edit to `event.payload` inside a completed step disappears on replay. Treat the event as input and return changes from the step. |
| [`no-nondeterminism-outside-step`](/reference/lint/#no-nondeterminism-outside-step) | A fresh timestamp or random value can send a replay down a different branch. Capture it in a step.                                  |
| [`deterministic-step-name`](/reference/lint/#deterministic-step-name)               | A random suffix gives the same step a different name on replay, so it can run again instead of reusing its result.                  |
| [`no-unsafe-promise-race`](/reference/lint/#no-unsafe-promise-race)                 | A different promise can win on replay. If you need a race, save the winner as the result of a single step.                          |
| [`await-workflow-steps`](/reference/lint/#await-workflow-steps)                     | The Workflow can finish before a step settles. Await the step or return its promise.                                                |
| [`no-console-outside-step`](/reference/lint/#no-console-outside-step)               | A log line can repeat on every replay, making a single order look like several. This rule warns rather than failing lint.           |

### Choose your rules

Enable the presets that fit your project in `oxlint.config.ts`:

- `durability({ workflows: true, opinionatedCf: true })` adds both optional groups to the core rules.
- `durability({ all: true })` enables every group. Explicit group settings take precedence, so `durability({ all: true, opinionatedCf: false })` skips the architecture checks.
- `durability({ core: false, workflows: true })` enables only the Workflows rules.

All rules except `no-console-outside-step` are errors. Overlapping checks report each issue once. To override a single rule, extend the config and use its `durability/<rule>` name:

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

Each rule's behavior and options, such as `service-worker-layout`'s `roots` and `mode`, are in the [rule reference](/reference/lint/#categories).

## Related

[Storage & migrations](/storage/) explains the migration lists `durability-migrations-only` enforces, and [RPC transforms](/transforms/) explains the handlers `transform-next-once` checks.
