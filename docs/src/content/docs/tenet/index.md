---
title: Tenet
description: Check whether old and new Workers and Durable Objects can call each other safely during a deployment or rollback.
---

Tenet helps you deploy RPC changes safely. **Two versions of a Worker can each pass TypeScript checks and still break when they call each other.** Tenet compares the public methods of `DurableObject` and `WorkerEntrypoint` classes across versions to catch those mismatches before deployment.

## When should you use it?

Run Tenet before changing either side of an RPC call, even if you always use `wrangler deploy`. **Deploying to 100% doesn't switch every location at once.** [Deployment changes can take a few seconds to propagate](https://developers.cloudflare.com/workers/versions-and-deployments/version-skew/#deployment-propagation). During that window, a new Worker can call an old one through a service binding, even if neither uses Durable Objects.

A gradual rollout extends that window. In a **health-mediated deployment**, you use signals such as error rates and latency to decide whether to advance, pause or roll back. A healthy first 10% doesn't tell you whether every combination of callers and receivers works. Tenet checks their RPC contracts before the rollout starts. You don't need the Durability runtime to use it.

## Example

Choose a **base** that represents what's still deployed. The **head** is the code you want to ship. If `origin/main` represents the deployed version and is available locally, run these commands from your Worker project's Git root with **Node.js 22+**:

```sh
npm install --save-dev @durability/tenet
npx tenet --version
npx tenet check origin/main
```

Tenet compares a local Git worktree with your current files, including uncommitted edits. It can run your package manager in both directories. Use `--no-install` if you've already prepared dependencies for both versions.

Suppose one `Inbox` Durable Object forwards a message to another. In v1, it calls `other.deliver('hello')`. In v2, you change both the caller and the receiver to use `other.deliver({ text: 'hello' })`. Tenet flags the change to the `deliver` parameter from `string` to `{ text: string }`.

## Why does it exist?

[Version affinity](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/version-affinity/) can keep related requests on the same Worker version while a deployment stays unchanged. It doesn't make a Durable Object switch versions to match each caller. During a [gradual deployment with Durable Objects](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/with-durable-objects/), **Cloudflare assigns a version to each object ID**, not to each request.

Set v2 to 10% and Cloudflare pins roughly 10% of your objects to v2. The rest still run v1. If you increase v2 to 20% and keep the versions in the same order, the first group stays on v2 and roughly another 10% of all objects join it.

That means Alice's `Inbox` can run v2 while Bob's still runs v1. Even though they share a class and ship in the same Worker, either direction can break:

- **Backward compatibility (old caller → new receiver):** Bob's inbox sends `'hello'`. Alice's inbox expects a `text` field.
- **Forward compatibility (new caller → old receiver):** Alice's inbox sends `{ text: 'hello' }`. Bob's inbox expects a string.

**Keep RPC compatible in both directions** across any versions that can coexist, including during a rollback. The same rule applies across different classes and Workers.

### Change it in three deployments

1. Add a method that takes `{ text: string }`. Keep `deliver` for existing callers.
2. Once every receiver has the new method, switch callers to it.
3. Remove `deliver` only when no live caller or rollback target can still use it.

[Roll out an incompatible change](/tenet/safe-rollouts/) walks through the code and what Tenet reports at each step.

Plan storage changes separately. [Rolling back Worker code](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) doesn't undo writes. If you migrate SQLite with Durability, add `--migrations` to [check that the schema can roll back](/tenet/migrations/). If v2 persists messages in the new format, check that the code you might roll back to can read them.

## What does Tenet check?

Tenet checks for removed classes, hidden or removed methods, lost overloads, stricter generic constraints, newly required arguments, narrower inputs and wider results. With Wrangler bindings it can also match calls to the services or Durable Objects that receive them.

## Choose a comparison

- **One Worker:** compare source directories or a Git ref. If the new version has a Wrangler config, Tenet also checks detected calls against the old implementation.
- **Multiple Workers:** compare [workspace roots](/tenet/workspaces/) to follow bindings across packages. Use `--env` to select a Wrangler environment.
- **A published API:** save a declaration snapshot. Snapshots describe contracts, not callers.

See [comparison commands and CI](/tenet/comparisons/) for examples. Use `npx tenet check origin/main --format json` for automation. Exit **0** means no incompatibilities detected, **1** means findings, and **2** means the check failed or was incomplete. With workspace call-site filtering, **exit 2 can still include confirmed findings**.

## Installation requirements

The npm package includes the TypeScript checker and all five native binaries. The launcher selects one by Node's platform and architecture. No install script, separate download or Rust toolchain is required.

- macOS: arm64 or x64.
- Linux: arm64 or x64 with glibc and libgcc. Plan on Ubuntu 22.04 (glibc 2.35) or newer. Alpine/musl isn't supported.
- Windows: x64. You may need the Microsoft Visual C++ x64 runtime.

For a global `tenet` command, run `npm install --global @durability/tenet`.

## Limits and next steps

Tenet doesn't run Workers, check stored data or prove that unchanged signatures still behave the same way. Dynamic method names, wrappers and missing declarations can hide calls. Keep your TypeScript checks and runtime tests.

- [Roll out an incompatible change](/tenet/safe-rollouts/)
- [Check SQLite migrations](/tenet/migrations/)
- [Caller detection and rollout findings](/tenet/caller-detection/)
- [Type checking and configuration](/tenet/type-checking/)
- [Editor setup and TypeScript plugin](/tenet/editors/)
