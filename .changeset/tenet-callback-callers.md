---
'@durability/tenet': patch
---

Fix `tenet` missing calls to Durable Objects reached through `exports`, and calls on stubs that a client library wraps in its own type. New code calling a method that the deployed Durable Object lacks, such as `connect(() => exports.Counter).andThen((counter) => counter.increment(1))`, is now reported. With `--callsites-only`, a receiver that Tenet can't resolve makes the check incomplete instead of passing.

Tenet also follows casts such as `env.API as unknown as ApiRpc`, and no longer reports a method as missing when the class inherits it from a package that Tenet doesn't read.
