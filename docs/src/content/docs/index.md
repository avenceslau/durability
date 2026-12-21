---
title: Durable work. Your objects.
description: Composable durable operations, alarms, delivery, and realtime sync for Cloudflare Workers.
---

Use Durability to run jobs, deliver messages and sync clients from your own Cloudflare Durable Objects. Keep your class, RPC methods and SQLite schema.

[Get started](/getting-started/) · [Choose a capability](/capabilities/) · [Explore the API](/reference/)

## Interactive blueprints

Open a drawing and try a failure. Jam a Fanout receiver, lose an Outbox acknowledgement or disconnect a Socket client. Watch what retries and what stays put.

**Stable primitives**

- [`01` Operations](/blueprints/operations/) _Skip saved steps on a retry._
- [`11` Alarms](/blueprints/alarms/) _Replace a reminder while it runs._
- [`02` Scheduler](/blueprints/scheduler/) _Share permits across jobs and alarms._
- [`03` Fanout](/blueprints/fanout/) _Retry only the failed delivery._
- [`04` Log](/blueprints/log/) _Read one stream with two cursors._
- [`05` Routing](/blueprints/routing/) _Widen the pool for new batches._
- [`06` Socket](/blueprints/socket/) _Replay events after a disconnect._
- [`12` Socket client](/blueprints/client/) _Compare a lost reply and an unsent call._

**Experimental primitives**

- [`07` Outbox](/blueprints/outbox/) _Replace a value during publication._
- [`13` Schedule](/blueprints/schedule/) _Retry an outcome without rerunning the job._
- [`14` Tracker](/blueprints/tracker/) _Wait for a specific job or alarm._
- [`08` Topology](/blueprints/topology/) _Drain a shard and update discovery._
- [`09` Semaphore](/blueprints/semaphore/) _Share two permits across three clients._
- [`15` Semaphore queue](/blueprints/semaphore-queue/) _Recover a missed release in client B._

**Transforms bonus** · [`10` Tiered cache](/blueprints/tiered-cache/) — See when a stale result can serve a request.

Based on [Thomas Ankcorn’s community gallery](https://durability-blueprints.ankcorn.dev/), adapted with permission. The [original drawings](https://github.com/Ankcorn/durability-blueprints) inspired the new cutaways.

## Small capabilities, composed together

| You need to…                                          | Reach for…                                |
| ----------------------------------------------------- | ----------------------------------------- |
| Accept a job, retry it, and retrieve its result       | [`Durability`](/primitives/operations/)   |
| Run named reminders or deferred work                  | [`DurabilityAlarms`](/primitives/alarms/) |
| Deliver each message independently to several targets | [`DurabilityFanout`](/primitives/fanout/) |
| Keep a stream consumers can rewind                    | [`DurabilityLog`](/primitives/log/)       |
| Connect browsers with typed RPC and replayable events | [`DurabilitySocket`](/primitives/socket/) |

Operations, alarms and deliveries share a scheduler and persist their work in your object's SQLite database. The browser client keeps pending calls in memory.

## Build a complete system

Explore [composition guides](/compositions/) for recurring billing, email delivery, live job dashboards, account-wide concurrency, and replayable streams. Each follows a complete application's data flow, with diagrams showing where a simpler design breaks and what recovers after failure.

Every [primitive](/capabilities/) has its own usage guide, paired with a dedicated deep dive in [Internals](/internals/) covering SQLite tables, alarms, recovery, and an interactive code walkthrough.

Use [Oxlint rules](/lint/) to catch mistakes in a single checkout and [Tenet](/tenet/) to check RPC compatibility across deployments.

Guides for [RPC transforms](/transforms/) and [storage and migrations](/storage/) cover the companion packages you use alongside the primitives. [Integrations](/integrations/) connect Durability to [TanStack DB](/integrations/tanstack-db/) collections in the browser and to [Vite](/integrations/vite/) builds that wire RPC transforms and Durable Object clients from your Wrangler config.

## Know the contract

- **At least once.** Pass stable idempotency keys to external systems; retries can repeat effects.
- **Acceptance is not completion.** Registration returns after persistence. Read the result separately.
- **Cloudflare-native.** Requires SQLite-backed Durable Objects; this is not a Node.js job runner.
- **Not workflow replay.** Memoized results last only while their work is unsettled.

Read [concepts and guarantees](/concepts/) before connecting a handler to an external system, or [choose a capability](/capabilities/) for the full stable and experimental catalog.
