---
title: Internals
description: How each Durability primitive uses your Durable Object's SQLite storage, physical alarm, memory, and recovery paths.
---

Each primitive in Durability lives inside the Durable Object you own. These pages explain what happens underneath the public API: which SQLite tables each primitive creates, how it shares the object's single physical alarm, what lives only in memory, and what survives or repeats after eviction, timeout, or crash.

Every page pairs a concise architectural breakdown with an interactive, source-linked walkthrough of the real implementation and example code. If you are deciding which primitive to use or looking for usage examples, start with [Choose a capability](/capabilities/) or the [Primitives](/primitives/operations/) guides.

## Stable primitives

| Primitive                | Public guide                     | Internals deep dive                                    |
| ------------------------ | -------------------------------- | ------------------------------------------------------ |
| `Durability`             | [Guide](/primitives/operations/) | [Durability internals](/internals/operations/)         |
| `DurabilityAlarms`       | [Guide](/primitives/alarms/)     | [DurabilityAlarms internals](/internals/alarms/)       |
| `DurabilityScheduler`    | [Guide](/primitives/scheduler/)  | [DurabilityScheduler internals](/internals/scheduler/) |
| `DurabilityFanout`       | [Guide](/primitives/fanout/)     | [DurabilityFanout internals](/internals/fanout/)       |
| `DurabilityLog`          | [Guide](/primitives/log/)        | [DurabilityLog internals](/internals/log/)             |
| `DurabilityRouting`      | [Guide](/primitives/routing/)    | [DurabilityRouting internals](/internals/routing/)     |
| `DurabilitySocket`       | [Guide](/primitives/socket/)     | [DurabilitySocket internals](/internals/socket/)       |
| `DurabilitySocketClient` | [Guide](/primitives/client/)     | [DurabilitySocketClient internals](/internals/client/) |

## Experimental primitives

| Primitive                  | Public guide                          | Internals deep dive                                               |
| -------------------------- | ------------------------------------- | ----------------------------------------------------------------- |
| `DurabilityOutbox`         | [Guide](/primitives/outbox/)          | [DurabilityOutbox internals](/internals/outbox/)                  |
| `DurabilitySchedule`       | [Guide](/primitives/schedule/)        | [DurabilitySchedule internals](/internals/schedule/)              |
| `DurabilityMachine`        | [Guide](/primitives/machine/)         | [DurabilityMachine internals](/internals/machine/)                |
| `DurabilityTracker`        | [Guide](/primitives/tracker/)         | [DurabilityTracker internals](/internals/tracker/)                |
| `DurabilityTopology`       | [Guide](/primitives/topology/)        | [DurabilityTopology internals](/internals/topology/)              |
| `DurabilitySemaphore`      | [Guide](/primitives/semaphore/)       | [DurabilitySemaphore internals](/internals/semaphore/)            |
| `DurabilitySemaphoreQueue` | [Guide](/primitives/semaphore-queue/) | [DurabilitySemaphoreQueue internals](/internals/semaphore-queue/) |
