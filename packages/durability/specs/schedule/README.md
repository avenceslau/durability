# Recurring Schedule checks

From the repository root with TLA-ts 0.0.22:

```sh
tla -frame -noTE 'packages/durability/specs/schedule/*.tla.ts'
```

These are bounded safety checks for [DurabilitySchedule](../../src/schedule/index.ts), not progress or exactly-once guarantees. Assume a nondecreasing clock, one live instance, serialized writes and a single channel. SQL, timers and asynchronous callbacks are modeled, not executed. See the [channel isolation tests](../../src/schedule/index.test.ts#L1351) and [workerd reset test](../../tests/schedule/worker.test.ts#L161).

- **[Cursor](cursor.tla.ts)** calls production [nextTick](../../src/schedule/cursor.ts). Time 0–4, versions 1–2, offsets 0 or 2, unit ticks or pause. Set, versioned cancel, reschedule and alarm transactions are atomic. Outcomes are immediately acknowledged. Check tombstone ties, fixed offsets, missed ticks and [no replay after increasing jitter](../../src/schedule/index.test.ts#L158).
- **[Deadlines](deadlines.tla.ts)** calls the same function with six calculator answers and jitter 0–2, including [overflow](../../src/schedule/index.test.ts#L177).
- **[Dispatch](dispatch.tla.ts)** abstracts three ticks and one or two slots. Claim and start are one step; recovery interrupts running rows. Check [FIFO after eviction](../../src/schedule/index.test.ts#L190), single attempts and [slots held through timeout](../../src/schedule/index.test.ts#L493).
- **[Delivery](delivery.tla.ts)** calls production [isHeld](../../src/schedule/holds.ts). One run, two recorded failures, retry at 1 or 4 versus tick 3, before scheduler minimum delays. A visible write can precede commit; eviction discards uncommitted changes and callbacks. Check [commit before delivery and late returns](../../src/schedule/index.test.ts#L584), stable outcomes, [retry wakes](../../src/schedule/index.test.ts#L254), [delivery rollback](../../src/schedule/index.test.ts#L608) and [exhaustion](../../src/schedule/index.test.ts#L726). Losing an acknowledgement permits repeating an attempt number, not rerunning the handler.
