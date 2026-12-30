---
'@durability/tenet': patch
---

Fix `tenet check` exiting 2 with "Cannot resolve RPC binding" when a change adds an RPC class and calls it. If another deployed Worker gains the class, Tenet now reports the calls that would fail until it's deployed, as `ClassNotInBase`. A new Durable Object class in the caller's own Worker passes, because no deployed object runs it yet.
