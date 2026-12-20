# Scheduler checks

From the repository root with TLA-ts (`tla` 0.0.22):

```sh
tla -frame -noTE 'packages/durability/specs/scheduler/*.tla.ts'
```

The first two specs model [Engine](../../src/scheduler/engine.ts) and [physical alarm](../../src/scheduler/physical-alarm.ts) protocols, not the storage runtime. The checker cannot load the full Engine module. Each model tracks the earliest pending deadline, with 0 meaning absent and a minimum physical delay of 2. **A live timer never satisfies the physical alarm invariant.**

- [Reconciliation](reconcile.tla.ts) splits `reconcilePhysicalAlarm` at `getAlarm`. Removing deadline 5 leaves nothing or deadline 6. One synchronous commit can add 1, 3 or 5; time can advance from 0 to 1 during the read. The transaction must neither delete nor postpone the committed fallback, even if the clock advances or the commit reuses the alarm. Check the live timer separately at completion. [Regression tests](../../src/scheduler/physical-alarm.test.ts#L189-L232).
- [Rollback](rollback.tla.ts) models `commit` and `checkKnownAlarm` at time 0. Up to three writes choose 0–3 and may roll back in the caller, undoing storage but not the cache. Reads can be invalidated; the repair transaction is atomic here. Once checks drain, both deadlines must agree with surviving work, including after rollback → commit → rollback. [Unit tests](../../src/scheduler/physical-alarm.test.ts#L234-L287) and [workerd eviction test](../../tests/alarms/physical-alarm.test.ts).
- [Replacement](replacement.tla.ts) imports [SharedTimer](../../src/shared/timer.ts) directly. It substitutes a fixed host clock and one native slot in the checker realm. One scheduling attempt at 2 and one failed attempt at 1 run in either order. The failed callback must be rejected without losing the previous deadline or changing the surviving count. Restoration can allocate; no timer fires. [Replacement and repeated-failure tests](../../src/shared-timer.test.ts#L244-L289).

**Progress:** weak fairness applies only to internal continuations. With finite interference, successful storage and a live instance, a started reconciliation finishes and requested checks drain. No fairness is assumed for incoming calls. These checks do not prove delivery, model active alarm passes or destruction, or cover eviction during repair or permanent failures.
