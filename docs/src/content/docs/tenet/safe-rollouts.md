---
title: Roll out an incompatible change
description: Replace an RPC method without breaking callers during a deployment or rollback, and use Tenet to check each step.
---

Sometimes the RPC change you want **is** incompatible. You can still ship it safely: split it into three deployments, so any two versions that run at the same time understand each other.

1. **Add** the new method next to the old one.
2. **Move** every caller to the new method.
3. **Remove** the old method.

Tenet checks each deployment against the one before it.

## Example

A `gateway` Worker sends messages to an `inbox` Worker through a service binding. Both are packages in one [workspace](/tenet/workspaces/). `deliver` takes a string, and you want it to take an object:

```ts
// packages/inbox/src/index.ts
export default class Inbox extends WorkerEntrypoint<Env> {
  async deliver(message: string): Promise<void> {
    await save(this.env, message);
  }
}

// packages/gateway/src/index.ts
await env.INBOX.deliver(text);
```

If you change both sides at once, Tenet exits 1 with findings in both directions. An old gateway would send a string to the new inbox, and a new gateway would send an object to the old one. Deploying the Workers in a different order only changes which call fails first.

### 1. Add the new method

Give the new contract a new name. Keep `deliver` working, and don't change the gateway yet:

```ts
// packages/inbox/src/index.ts
export default class Inbox extends WorkerEntrypoint<Env> {
  /** @deprecated Use deliverMessage. */
  async deliver(message: string): Promise<void> {
    await this.deliverMessage({ text: message });
  }

  async deliverMessage(message: { text: string }): Promise<void> {
    await save(this.env, message.text);
  }
}
```

```sh
npx tenet check origin/main # exit 0
```

Deploy the inbox to 100% and let the deployment finish before you continue.

### 2. Move the callers

```ts
// packages/gateway/src/index.ts
await env.INBOX.deliverMessage({ text });
```

```sh
npx tenet check origin/main # exit 0
```

The check passes because the deployed inbox already has `deliverMessage`. If you skip step 1, Tenet reports that the method "doesn't exist in base implementation".

Deploy the gateway to 100%. You can roll it back at any point, because the inbox still accepts both calls.

### 3. Remove the old method

Wait until nothing can call `deliver` anymore. Check for:

- Versions of the gateway that are still receiving traffic, or that you might roll back to.
- Callers outside this repository.
- Saved work, such as queued messages or durable operations, that calls `deliver` when it runs.

Then delete `deliver` from the inbox. Tenet still reports the removal by default, because it can't know that you finished step 2. In a workspace, ask it to report only changes with detected callers:

```sh
npx tenet check origin/main                  # exit 1: method 'deliver' removed
npx tenet check origin/main --callsites-only # exit 0: no detected callers
```

Use `--callsites-only` for this step, not as a way to silence earlier ones. It can't see callers in other repositories.

After this deployment, don't roll the gateway back past step 2. Those versions still call `deliver`.

## One Worker that calls itself

The same three steps apply when a Durable Object calls another object of the same class. Use three separate deployments of that Worker, because old and new objects run side by side during each one.

`--callsites-only` needs a workspace, so for a single Worker step 3 always exits 1. Confirm that the removed method is the only finding, then approve it in review.

## Why not accept both types in one method?

Widening the parameter to `string | { text: string }` also works in production, and keeps the method name. It is harder to check:

- **Step 1 depends on the caller's types.** It passes if the type of each argument shows that callers still send the old form. If a variable is typed as `string | { text: string }`, or Tenet can't tell its type, it reports that the old inbox "may not satisfy the new contract".
- **Step 3 exits 1, even with `--callsites-only`.** The method still has callers, and Tenet doesn't confirm that each one sends the new form.

A new name makes both steps something Tenet can verify, whatever the callers' types.

## Other changes

| Change                    | Deploy in this order                                               | What Tenet reports                                                                       |
| ------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Add a result field        | Return it, then read it.                                           | Passes in that order. Exits 1 if a caller reads it before the deployed version sends it. |
| Remove a result field     | Stop reading it, then stop returning it.                           | The second step exits 1, even if no caller reads the field. Review the call sites.       |
| Add an optional argument  | Accept it, then send it.                                           | Passes, even in one deployment. An old receiver silently ignores the argument.           |
| Make an argument required | Accept it as optional, send it from every caller, then require it. | The last step exits 1. Check that every caller sends it, or add a new method instead.    |
| Rename a method           | Follow the three steps above.                                      | Passes, with `--callsites-only` for the last step.                                       |

## Pick the right base

Each check compares only two versions. The examples use `origin/main`, which is right only if `main` is what's deployed. If you merge faster than you deploy, tag each release and compare against the tag. If you might roll back further than one version, check against that version too:

```sh
npx tenet check gateway-2026-12-01
```

Tenet compares contracts, not stored data or behavior. If the change also affects what you save, make sure the version you might roll back to can read it. For SQLite schemas migrated by Durability, [add `--migrations`](/tenet/migrations/).
