# Named alarm safety checks

From the repository root with TLA-ts 0.0.35:

```sh
tla -frame -noTE 'packages/durability/specs/alarms/*.tla.ts'
```

These are bounded protocol models, not imports of the implementation. TLA-ts cannot run the asynchronous SQL protocol, and the checker fails during preparation when importing [every.ts](../../src/alarms/every.ts). Run the paired TypeScript tests too: a production change alone cannot change these models.

- [Cancellation](cancel.tla.ts) separates [deletion from controller lookup](../../src/alarms/index.ts#L278). One name in one channel starts pending. Up to three fresh generations, one running handler and one outstanding cancellation can interleave with replacement and settlement. Zero means absent. Deletion must capture the pending generation; only its still-running handler must be signalled. Stale settlement must preserve the current row. See [unit tests](../../src/alarms/cancel.test.ts#L54) and [workerd](../../tests/alarms/worker.test.ts#L36).
- [Deadlines](deadline.tla.ts) checks [rounding and overflow](../../src/alarms/every.ts#L110) for clocks 0 and 1,700,000,000,000 ms and eight delay samples including fractions, zero, the remaining safe range and one beyond it. For each of [activity raise](../../src/alarms/index.ts#L168), success and terminal failure, valid deadlines must be the earliest whole millisecond satisfying the delay. Invalid deadlines reject a raise or [stop recurrence](../../src/alarms/occurrences.ts#L163) without replaying success or losing terminal failure. See [unit tests](../../src/alarms/every.test.ts#L216) and [workerd](../../tests/alarms/worker.test.ts#L62).

Assumes atomic committed row changes, unique generations and an integer clock. Retry timing, platform delivery and progress are outside these safety checks.
