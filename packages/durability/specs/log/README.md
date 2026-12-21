# DurabilityLog bounded checks

From the repository root, with the installed TLA-ts 0.0.22:

```sh
corepack pnpm --filter durability exec tsc -p specs
node_modules/.bin/tla 'packages/durability/specs/log/*.tla.ts' -frame -noTE
corepack pnpm --filter durability exec vitest run src/log/index.test.ts
corepack pnpm --filter durability exec vitest run --config vitest.workers.config.ts tests/log/worker.test.ts
```

These are safety checks, not liveness proofs. No fairness, eventual retry, clock progress, successful storage or eventual consumer settlement is assumed. The models are independent projections, not one search over their product. Only `ranges` imports production code. TLA-ts does not run the async Durable Object, its SQLite transactions, UTF-8 codec or cold adapter. Atomic steps below assume synchronous transactions either commit in full or roll back. Tests exercise those boundaries, including an abort on the second insert after a split payload.

## What is checked

- **append** models `appendRecords` and hot removal. Two channels, two keys, batches of two, at most three allocated offsets per channel. A key costs one or three byte units (inline or split). The reference history assigns offsets one input at a time, ignoring its deleted prefix. Check returned offsets, distinct hot keys, contiguous allocation and exact hot byte totals across removal and reuse. No conflicting bodies for one key. Compare the duplicate, channel, part deletion and rollback tests.
- **flush** models `RetentionPass.flushExpired` for the segment starting at zero, two to four immutable records, retention of one. Endpoints are exclusive, zero means absent. Prepare persists the range; put records the attempted remote segment; crash loses only the in-flight call, including after a lost response. Discard removes offset zero. Check stable retry contents (offsets identify immutable records), publication before removal and no index of discarded data. One writer; concurrent trims and exact payloads after restart are tested in TypeScript. Unindexed remote objects may survive discard.
- **redelivery** models `LogReader.readLeasedRange` over offsets 0–2, initially only 0 cold. Each flush moves one more record. A cold read yields before its result; a hot read consumes the remaining hot rows synchronously. A successful delivery must contain the entire ordered range. See “refreshes the hot boundary”.
- **ranges** calls production `retainedRanges` for inclusive lease starts 0–2 and ends 0–3, a gap starting inside the lease, and resume offsets 1–5 after the missing offset. Check ordered, nonempty pieces containing exactly the surviving offsets once. Consumer recovery, slot limits, discard during write and out-of-order ACK across a gap are tested against SQLite.
- **leases** models allocation, `claimOldestPendingOrExpiredLease`, `settleLease` and `LogLeases.settleAndAdvance` for one consumer, two single-offset ranges and two batch generations per range. Check rejected double/stale settlements and the exact contiguous ACK prefix. Expiry permits reclaim; it is replacement or settlement that invalidates the ID. No manual commits, poison or retention in this projection. See the expired-holder, late ACK and wrong-consumer tests.
- **claims** splits `LogLeases.#redeliver` at the asynchronous read. A complete hot range is claimed and counted synchronously in `claimHotLease` instead. One previously delivered range, two possible further claims; either read can fail, expire or finish late. Check that a superseded read cannot deliver and only returned deliveries count. Failed reads are immediately reclaimable. No poison callback or other ranges here. See the slow-read, failed-read and split-slot tests.

## Sensitivity

With the original pending range left intact, prepare → put → discard → finish violates `noDiscardedLocator`. With the original hot boundary, read cold → flush 1 → resume → read hot returns [0, 2], violating `wholeRange`. Without the post-read ID check, claim → expire → reclaim → finish the first read violates `noSupersededDelivery`. Counting attempts at claim violates `onlyCountDeliveries` before any read completes.

Scratch mutations also failed when retry preparation widened a stored segment after append and crash, when a stale NACK was accepted after reclaim, and when duplicate inputs each consumed an offset. Mutations are not part of the CI models.
