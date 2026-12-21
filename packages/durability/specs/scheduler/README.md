# Scheduler checks

From the repository root with TLA-ts (`tla` 0.0.22):

```sh
tla -frame -noTE 'packages/durability/specs/scheduler/*.tla.ts'
```

The first two specs model [Engine](../../src/scheduler/engine.ts) and [physical alarm](../../src/scheduler/physical-alarm.ts) protocols, not the storage runtime. The checker cannot load the full Engine module. Each model tracks the earliest pending deadline, with 0 meaning absent and a minimum physical delay of 2. **A live timer never satisfies the physical alarm invariant.**

- [Reconciliation](reconcile.tla.ts) splits the transaction at its single alarm read. Up to three synchronous writes can replace or remove the earliest row, roll back, or restore an earlier value while the clock advances from 0 to 2. These savepoints cannot commit independently. The transaction must keep a valid stored alarm; if it needs a new one, the minimum delay starts when the read finishes, not at a savepoint. A later commit can still update the alarm after the decision. The model checks the physical deadline before any repair, checks the live timer separately, and allows the outer transaction to abort. A platform delivery defers deletion, and a requested retry runs in its own transaction after commit or rollback. [Regression tests](../../src/scheduler/physical-alarm.test.ts).
- [Rollback](rollback.tla.ts) models `commit` and `checkKnownAlarm` at time 0. Up to three writes choose 0–3 and may roll back in the caller, undoing storage but not the cache. Reads can be invalidated; the repair transaction is atomic here. Once checks drain, both deadlines must agree with surviving work, including after rollback → commit → rollback. [Unit tests](../../src/scheduler/physical-alarm.test.ts) and [workerd eviction test](../../tests/alarms/physical-alarm.test.ts).
- [Replacement](replacement.tla.ts) imports [SharedTimer](../../src/shared/timer.ts) directly. It substitutes a fixed host clock and one native slot in the checker realm. One scheduling attempt at 2 and one failed attempt at 1 run in either order. The failed callback must be rejected without losing the previous deadline or changing the surviving count. Restoration can allocate; no timer fires. [Replacement and repeated-failure tests](../../src/shared-timer.test.ts#L244-L289).

**Progress:** weak fairness applies only to internal continuations. With finite interference, successful storage and a live instance, a started reconciliation finishes and requested checks drain. No fairness is assumed for incoming calls. The delivery flag is fixed per reconciliation. These checks do not model participant execution, destruction, eviction during repair or permanent failures. Rollbacks after the alarm decision are covered by the separate rollback model, not combined with the reconciliation interleavings.
