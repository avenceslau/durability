# Machine safety checks

From the repository root, with the installed TLA-ts 0.0.22:

```sh
corepack pnpm --filter durability exec tsc -p specs
for file in packages/durability/specs/machine/*.tla.ts; do
  node_modules/.bin/tla "$file" -frame -noTE || exit 1
done
corepack pnpm --filter durability exec vitest run src/machine/tests
corepack pnpm --filter durability exec vitest run --config vitest.machine.config.ts tests/machine
```

These are finite safety models of the host, not a verification of XState, SQLite, Workers, or delivery outside the object. No fairness, eventual wake, successful retry or eventual actor completion is assumed. The frames should list the actions and invariants below. Only the callback sender predicate runs production code. The other models represent synchronous transactions, XState transitions and alarm passes explicitly; the tests exercise the real adapter with XState 6.0.0-beta.8.

## Commits and isolation

`commits.tla.ts` models `Transitions.apply`, `Committer.commitStep` and `Instances.sync`. Two channels each have a default and a keyed instance. Up to three `send` attempts enter waiting or finish, staging one message per transition and setting or cancelling a timer. An action can throw before the snapshot write, or the caller can roll back after memory advances. The next send or `confirm` reconciles memory. `atomicAndIsolated` compares every slot's snapshot, timer, undelivered count and last announced revision against a separate history of committed requests. It assumes rollback undoes all SQL writes; it does not model deletion sequences, outbox consumption or asynchronous rollback after notification.

See `src/machine/tests/index.test.ts` (actions and same-turn rollback), `job.test.ts` (rolled-back staging), `keyed.test.ts` and `tests/machine/worker.test.ts` (transaction rollback and alarm).

## Callback identity

`callbacks.tla.ts` starts with one running child. `enqueue`, `reenter`, `leave`, `confirm`, `reload` and `deliver` separate the snapshot change from child cleanup. One event can wait across one re-entry and one execution replacement. Different actor objects deliberately share an id and address. `noLateReply` and `currentReplyAccepted` compare the adapter's decision, including the imported `isCurrentSender`, to the child number. Reload models replacing an execution while a callback is pending, not persistence of the event across eviction.

Beta.8 checks session ids for actor completion, but `sendBack` delivers an ordinary event and cleanup is deferred. With only the old execution check, `enqueue → reenter → deliver` changes the replacement's state. See `actors.test.ts` for queued and immediate callbacks before cleanup, deletion under a reused key, valid callback delivery and late async results.

## Deadlines and recovery

`deadlines.tla.ts` follows one deadline and one invoked child. Time is 0–2, a new delay is one tick, and zero means no row. Up to three starts can each schedule two occurrences (numbered from one here). `listDue` captures one row of `dueTimers`; another firing can cause `reenter`, `deleteAndStart` or `rollbackDelete` before `fire`. During the pass, `Instances` records the first start id deleted per key; after synchronization in `Transitions.apply`, a listed row for a deleted key is rejected unless the recorded start id still stands (a rolled-back deletion), and error-path postponement conditions on that start id too. XState checks occurrence within a start. `evict` loses live execution, and `recover` represents `ActorRunner.restartInterrupted`, including the choice to leave on interruption. `noEarlyExpiry`, `activeWorkMatchesDeadline` and `noExpiredRestart` check timer ownership and recovery order. This omits timer delivery errors and physical alarm timing.

Without the pass-scoped deletion check, `tick → listDue → deleteAndStart → fire` expires the new instance at 1 instead of 2. See `timers.test.ts` for this batch with the same key on two channels, repeated deletion, rolled-back deletion, `0ms` replacement timers, error postponement, re-entry within a start and overdue work beyond a batch. `actors.test.ts` covers leaving on interruption.

## Finalization

`finalization.tla.ts` models one default and one keyed instance, a queue entry and a replace entry, and the three `destroyOnDone` choices. `configure`, `finish`, `evict`, `delivered` and `alarm` cover a cached final state ahead of storage after rollback or absent after eviction. `onlyFinalDefaultDestroys`, `respectDeliveryPolicy`, `alarmHonorsFinalState` and `onlyFinalRefuses` check the decision on an alarm, not whether an alarm runs. Destruction is one irreversible decision here; the model retains the final state as evidence, not as a surviving SQL row. See `final.test.ts` for both outbox modes, discard, rollback, eviction and keyed completion.
