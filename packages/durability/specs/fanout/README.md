# Fanout safety checks

From the repository root (TLA-ts 0.0.22):

```sh
corepack pnpm --dir packages/durability exec tsc -p specs
for spec in packages/durability/specs/fanout/*.tla.ts; do
  node_modules/.bin/tla "$spec" -frame -noTE || exit 1
done
corepack pnpm --dir packages/durability exec vitest run src/fanout
corepack pnpm --dir packages/durability exec vitest run --config vitest.workers.config.ts tests/fanout
```

Only [isNonEmptyString](../../src/shared/predicates.ts) runs directly. These are bounded models of private methods, not execution of Durable Object transactions, timers or RPCs. Each model starts at a different point in one channel. Run the linked tests against the implementation as well.

- [Registration](registration.tla.ts) models [enqueue](../../src/fanout/index.ts#L193) as one atomic transition. A two-entry batch starts with a fresh key (represented by its presence only), then an empty ID or `job`, two payloads, and either or both recipients. The prefix must commit exactly when the batch is valid. The tracked key can have two generations. A repeat cannot change the originally accepted payload or restore a settled recipient. [Removal](../../src/fanout/store.ts#L214) checks ownership, count and last-share deletion. [Deduplication, conflict rollback and target changes](../../src/fanout/index.test.ts#L116) · [Workers rollback](../../tests/fanout/worker.test.ts)
- [Delivery](delivery.tla.ts) follows one accepted obligation with a configured DLQ and two attempts. [Run due](../../src/fanout/index.ts#L296) advances to eligibility. [Settlement](../../src/fanout/batch.ts#L286) accepts only the open attempt; retry includes implicit retry on timeout or throw. [Terminal intent](../../src/fanout/settlement.ts#L129) must precede writing. A crash loses live callbacks and knowledge of a completed write, not the persisted row or external effect. The same handoff may repeat, but consumer delivery cannot resume after intent. [Outage and interrupted final claim](../../src/fanout/index.test.ts#L273) · [Late capability](../../src/fanout/index.test.ts#L460)
- [Batch](batch.tla.ts) starts with two open messages on their final attempt under `ackOnReturn`. [Timeout recovery](../../src/fanout/batch.ts#L59) starts the first handoff and waits before visiting the second. A successful return must acknowledge both before timeout and neither afterward. [Late return regression](../../src/fanout/index.test.ts#L626)
- [Storage](storage.tla.ts) explores two independent writes, either completion order, success, distinct errors and timeout with zero or one completion. Closing the batch stands for the deadline if any write remains pending, otherwise normal completion. With successful settlement transactions, only completed successes get ACKs and each failure retains its own cause. [Partial batch](../../src/fanout/index.test.ts#L595) · [Error attribution and reclaim](../../src/fanout/index.test.ts#L659)

Sensitivity: removing the late-return guard fails `timeoutNeverAutoAcks` on timeout → return during the first handoff. Using the old batch-wide error fails `independentResults` on second write rejects → first times out. Omitting prefix rollback or ignoring persisted dead-letter phase on restart also fails the corresponding invariant.

Safety only, with no fairness assumptions. No proof of eventual scheduling, finite outage duration, exactly-once effects, or arbitrary batch sizes. The models assume atomic SQLite commits and distinct generations. They omit commit uncertainty, physical alarms, policy changes, backoff lengths, memoization and channel scheduling. The [Workers tests](../../tests/fanout/worker.test.ts) exercise actual SQLite, RPC and eviction; the unit tests control callback timing and simulate restart over retained storage.
