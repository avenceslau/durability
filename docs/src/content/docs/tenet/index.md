---
title: Tenet
description: Check TypeScript RPC compatibility across versions of Cloudflare Workers and Durable Objects before a rolling deployment.
---

Tenet compares the public TypeScript methods of `DurableObject` and `WorkerEntrypoint` classes across two versions of your code. Use the findings to decide when to keep an old method or deploy a service before its callers.

## When should you use it?

Run Tenet before changing an RPC API or deploying a caller that uses a new feature. Choose a **base** that represents what's still deployed. The **head** is the code you want to ship. You don't need to use the Durability runtime.

## Example

From your Worker project's Git root, install the CLI with **Node.js 22+**. If `origin/main` represents the deployed version and is available locally, run:

```sh
npm install --save-dev @durability/tenet
npx tenet --version
npx tenet check origin/main
```

Tenet compares a local Git worktree with your current files, including uncommitted edits. It can run your package manager in both directories. Use `--no-install` if you've already prepared dependencies for both versions.

Suppose you change `read(id: string | number)` to `read(id: string)`. Tenet reports a breaking change: a deployed caller can still send a number. Keep accepting both types until those callers have migrated. For results the rule reverses: changing a return type from `string` to `string | null` breaks callers that expect a string.

## Why does it exist?

TypeScript can accept the new caller and service together even when rolling them out separately would break requests. Check both directions:

- **Backward:** can the new service still handle old callers? Keep the old API while you migrate callers, then remove it in a later release.
- **Forward:** can the old service handle new callers? If the new caller uses `reserve()` and the old service lacks it, deploy the service first and wait for old instances to drain.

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

Tenet doesn't run Workers, validate storage migrations or prove that unchanged signatures still behave the same way. Dynamic method names, wrappers and missing declarations can hide calls. Keep your TypeScript checks and runtime tests.

- [Caller detection and rollout findings](/tenet/caller-detection/)
- [Type checking and configuration](/tenet/type-checking/)
- [Editor setup and TypeScript plugin](/tenet/editors/)
- [Development and releases](/tenet/development/)
