# Operation and named alarm safety checks

From the repository root with TLA-ts 0.0.22:

```sh
tla -frame -noTE 'packages/durability/specs/operations/*.tla.ts'
```

These are bounded protocol models, not imports of the implementation. The decisions live inside async execution, SQL and private scheduler state, not standalone pure functions. The linked Vitest regressions exercise the actual TypeScript. Keep the models and tests together when changing those decisions.

- **[Timeout settlement](timeout.tla.ts)** — One attempt with retry budget left: operation, default alarm or retry-enabled alarm. A direct handler promise can resolve normally or synchronously on abort. The first queued reaction wins; once the timer fires, the outcome must be retry or terminal failure according to policy, never success. See [`Engine.startExecution`](../../src/scheduler/engine.ts), [attempt execution](../../src/scheduler/attempts.ts), [alarm timeout policy](../../src/alarms/index.ts) and [abort-listener tests](../../src/scheduler/attempt-timeout.test.ts).
- **[Memo ownership](memo.tla.ts)** — One pending operation or alarm generation, one key, two attempts, one in-flight callback per attempt. Timeout alone does not change ownership; the retry claim does. Only the owner may read, start or save. It must reuse a saved value, including one from the prior attempt. Callback completion can interleave with retry. See [`createMemoize`](../../src/memoize/index.ts), [operation and alarm retry tests](../../src/memoize/superseded.test.ts) and [memo tests](../../src/memoize/index.test.ts).
- **[ID reuse](reuse.tla.ts)** — One operation ID, two generations, two permits, `liveTimers` enabled. Purge can leave the original handler running while a replacement starts eagerly. In either settlement order the [scheduler's tracked key](../../src/scheduler/engine.ts) must match the [helper's active execution](../../src/operations/index.ts). Two consecutive empty timer passes would expose lost tracking. See the [reuse regression](../../src/operations/reuse.test.ts).

Actions abstract atomic storage decisions and timer tasks. These safety checks assume successful storage and do not establish progress, real-time deadlines, crash recovery or exactly-once side effects.
