# Outbox safety checks

From the repository root with TLA-ts 0.0.22:

```sh
tla -frame -noTE 'packages/durability/specs/outbox/*.tla.ts'
corepack pnpm --dir packages/durability exec vitest run src/outbox
```

These are bounded protocol models, not execution of SQLite or the scheduler.
Only [`entityOf`](../../src/outbox/entries.ts#L53) is imported directly.
The retry policy is private; importing the full config module through
`parseConfig` crashes this checker version. Run the paired TypeScript tests
to check the implementation. Keep the models and tests together when changing
the protocols.

- [Retry](retry.tla.ts): one head, two transient failures, policy results
  −1 (invalid), 0 or 10 ms, floors 0, 1.25, 1.75, 90000.25 or 2³¹ ms.
  The first failure must record an integer delay at the rounded-up floor or
  policy, whichever is later, subject to the timer cap. Invalid policy uses
  60 seconds before applying the floor. Editing the delivery key and attempt
  (0, 1 or 5) must not change settlement identity, accounting or the second
  failure's dead letter. Time advances to eligibility between failures.
  [Policy](../../src/outbox/config.ts#L180) · [Delivery and settlement](../../src/outbox/queue/index.ts#L375) · [Tests](../../src/outbox/queue.test.ts#L351)
- [Staging](stage.tla.ts): one outer stage, optionally an existing key, up
  to two synchronous getter inserts with rollback. Only `other` represents
  a different key. The insert counter stands for changes of the last insert
  UUID, even on rollback. A held key skips serialization; nested rows retain
  their positions and the outer call returns the first insertion's position
  without duplicating its key.
  [Staging code](../../src/outbox/queue/index.ts#L207) · [Tests](../../src/outbox/queue.test.ts#L855)
- [Replace](replace.tla.ts): one key, up to two committed versions, one
  in-flight claim, repeatable retry/due cycles. Version stands for generation
  under a single live owner. A stale ACK cannot delete the replacement and
  a stale retry cannot postpone it.
  [Settlement](../../src/outbox/replace.ts#L409) · [ACK test](../../src/outbox/index.test.ts#L158) · [Retry test](../../src/outbox/index.test.ts#L276)

Safety only: no progress, external exactly-once or crash-recovery proof.
Two stronger properties are **not supported**: floors above 2,147,483,647 ms
are capped, and the 15-second cooldown after a settlement callback throws
is in memory. Eviction can allow earlier redelivery.
