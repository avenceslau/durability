# Scheduler checks

From the repository root with TLA-ts (`tla` 0.0.35):

```sh
tla -frame -noTE 'packages/durability/specs/scheduler/*.tla.ts'
```

The first two specs model [Engine](../../src/scheduler/engine.ts) and [physical alarm](../../src/scheduler/physical-alarm.ts) protocols, not the storage runtime. The checker cannot load the full Engine module. Each model tracks the earliest pending deadline, with 0 meaning absent and a minimum physical delay of 2. **A live timer never satisfies the physical alarm invariant.**

- [Reconciliation](reconcile.tla.ts) splits the transaction at its single alarm read. Up to three synchronous writes can replace or remove the earliest row, roll back, or restore an earlier value while the clock advances from 0 to 2. These savepoints cannot commit independently. The transaction must keep a valid stored alarm; if it needs a new one, the minimum delay starts when the read finishes, not at a savepoint. A later commit can still update the alarm after the decision. The model checks the physical deadline before any repair, checks the live timer separately, and allows the outer transaction to abort. A platform delivery defers deletion, and a requested retry runs in its own transaction after commit or rollback. [Regression tests](../../src/scheduler/physical-alarm.test.ts).
- [Rollback](rollback.tla.ts) models `commit` and `checkKnownAlarm` at time 0. Up to three writes choose 0–3 and may roll back in the caller, undoing storage but not the cache. Reads can be invalidated; the repair transaction is atomic here. A caller can also roll back an asynchronous transaction later, after the check has read the alarm or finished. Once checks drain, the physical deadline must agree with surviving work and nearby work must have a live timer, including after rollback → commit → rollback. The timer may outlive cancelled work, because a rollback can restore that work without telling the scheduler. [Unit tests](../../src/scheduler/physical-alarm.test.ts) and [workerd eviction test](../../tests/alarms/physical-alarm.test.ts).
- [Replacement](replacement.tla.ts) imports [SharedTimer](../../src/shared/timer.ts) directly. It substitutes a fixed host clock and one native slot in the checker realm. One scheduling attempt at 2 and one failed attempt at 1 run in either order. The failed callback must be rejected without losing the previous deadline or changing the surviving count. Restoration can allocate; no timer fires. [Replacement and repeated-failure tests](../../src/shared-timer.test.ts#L244-L289).

## Compared with recordings

[rollback.conformance.test.ts](../rollback.conformance.test.ts) runs the real scheduler with random commits and rollbacks, records its state after every step, and asks the checker whether the rollback model allows each recording. It runs with the unit tests. Change the model and the scheduler together, or this test fails.

The model follows two orderings observed in workerd. An outstanding alarm read resolves before an asynchronous transaction's callback starts. A repair started by that callback's own write runs inside the transaction and is rolled back with it; one that was already waiting runs afterwards. The recordings use the storage fake and don't cover repairs inside an open transaction.

**Progress:** weak fairness applies only to internal continuations. With finite interference, successful storage and a live instance, a started reconciliation finishes and requested checks drain. No fairness is assumed for incoming calls. The delivery flag is fixed per reconciliation. These checks do not model participant execution, destruction, eviction during repair or permanent failures. Rollbacks after the alarm decision are covered by the separate rollback model, not combined with the reconciliation interleavings.
