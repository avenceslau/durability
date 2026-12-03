---
'@durability/lint': patch
---

`abort-after-sync` accepts synchronous code that does not write to storage between `await ctx.storage.sync()` and `ctx.abort()`, such as disposing a helper, aborting an `AbortController` or logging, and an `abort()` in an `if` or `switch` branch, labelled block or `try`, `catch` or `finally` block after the `sync()`. An `await`, a storage write, a call that is passed the state or its storage, or a called function that writes in between is still rejected.
