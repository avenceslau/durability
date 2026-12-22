---
title: API overview
description: Package entry points, core defaults, and links to the complete API reference.
---

## Entry points

| Import                                     | Purpose                                                                                                   |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `durability`                               | Operations, named alarms, scheduler, fanout, retained log, migration helpers, lifecycle types, and errors |
| `durability/utils`                         | Retry and timing utilities, including `exponential` and `jitter`                                          |
| `durability/routing`                       | Object-side load observation and client-side shard selection                                              |
| `durability/socket`                        | Durable Object WebSocket server, typed events, and schema-validated inbound RPC                           |
| `durability/client`                        | Browser-safe WebSocket client and client transforms; no Workers runtime imports                           |
| `durability/experimental`                  | Outbox, schedule, topology, and work tracking                                                             |
| `durability/experimental/xstate`           | Durable XState machines; XState is an optional peer dependency                                            |
| `durability/experimental/semaphore`        | Shared concurrency holder, client, and admission queue                                                    |
| `durability/experimental/workflows`        | Cloudflare Workflow events streamed from a Worker over Server-Sent Events                                 |
| `durability/experimental/workflows/client` | Browser-safe client for those events; no Workers runtime imports                                          |
| `@durability/storage`                      | Shared storage migration types                                                                            |
| `@durability/transforms`                   | Typed caller/callee transforms for Cloudflare RPC                                                         |
| `@durability/transforms/vite`              | Build-time RPC and Durable Object wiring                                                                  |
| `@durability/lint`                         | Oxlint rules for migration and alarm delegation safety                                                    |
| `@durability/tanstack-db`                  | TanStack DB collections over Durability socket snapshots and events                                       |

Import browser code from `durability/client` or `durability/experimental/workflows/client`, and use type-only imports for Worker-side types in browser modules. Experimental APIs do not carry the stable root package's semver guarantee.

## Core configuration defaults

These defaults apply to operations and named alarms unless otherwise specified. Other capabilities define their own policies in the reference.

| Option                         | Default                      | Scope                                                                 |
| ------------------------------ | ---------------------------- | --------------------------------------------------------------------- |
| `attemptTimeoutMs`             | `300_000` (5 minutes)        | Global execution policy or per method                                 |
| `retries.maxAttempts`          | `5`, including the first     | Global execution policy or per method                                 |
| `retries.delay`                | Jittered exponential backoff | Global execution policy or per method                                 |
| `methods.<name>`               | No overrides                 | Operation or alarm handler policy                                     |
| `methods.<name>.retryTimeouts` | `false`                      | Named alarms only                                                     |
| `alarmConcurrency`             | `10`                         | The object's scheduler; also accepted by a helper using `context`     |
| `alarmMinDelayMs`              | `15_000`                     | Physical alarm delay; allowed range `1_000`–`15_000`                  |
| `alarmHandoffMs`               | `840_000` (14 minutes)       | Alarm handoff of the object's scheduler                               |
| `channel`                      | `'default'`                  | One instance of a helper kind per channel; scopes its IDs and records |
| `includeResults`               | `false`                      | Opt-in operation results in lifecycle events                          |

Pass **either** `context` **or** `scheduler`, not both. Either way the helper joins the object's one scheduler, and a scheduler option set to a different value by two attachments throws. `handlers` defines the generated methods; names that collide with built-in instance members are rejected.

## Primitive reference

Each primitive has its own source file and navigation entry covering when to use it, a working example, guarantees, and API details, paired with an architecture deep dive in [Internals](/internals/):

- [Durability](/primitives/operations/), [DurabilityAlarms](/primitives/alarms/), and [DurabilityScheduler](/primitives/scheduler/).
- [DurabilityFanout](/primitives/fanout/), [DurabilityLog](/primitives/log/), and [DurabilityRouting](/primitives/routing/).
- [DurabilitySocket](/primitives/socket/) and [DurabilitySocketClient](/primitives/client/).
- Experimental: [Outbox](/primitives/outbox/), [Schedule](/primitives/schedule/), [Machine](/primitives/machine/), [Tracker](/primitives/tracker/), [Topology](/primitives/topology/), [Semaphore](/primitives/semaphore/), and [SemaphoreQueue](/primitives/semaphore-queue/).

Cross-cutting references cover [delivery guarantees](/reference/guarantees/), [retries](/reference/retries/), [memoization](/reference/memoization/), [migrations](/reference/migrations/), [retention](/reference/retention/), and [lifecycle hooks](/reference/lifecycle/). To show a Cloudflare Workflow's progress in a browser, see [Workflow events](/reference/workflow-events/).

For complete systems combining these APIs, read the [composition guides](/compositions/).

## Companion packages

Use these guides for setup and the linked references for details:

- Storage: [Storage & migrations guide](/storage/) · [Storage types reference](/reference/storage/).
- RPC transforms: [guide](/transforms/) · [API reference](/reference/transforms/) — caller/callee APIs, built-ins, caching, and Vite setup.
- Lint rules: [Oxlint setup guide](/lint/) · [rule reference](/reference/lint/).
- RPC compatibility: [Tenet setup guide](/tenet/) · [comparisons and CI](/tenet/comparisons/).
- TanStack DB: [integration guide](/integrations/tanstack-db/) · [API reference](/reference/tanstack-db/).

Edit primitive guides in `docs/src/content/docs/primitives/`, integration guides in `docs/src/content/docs/integrations/`, the transforms, storage, and lint guides in `docs/src/content/docs/{transforms,storage,lint}.md`, and implementation walkthroughs in `docs/src/content/docs/internals/`. Edit a companion package's README to update its generated reference page. For Tenet, edit `docs/src/content/docs/tenet/` directly; its overview supplies the npm README.
