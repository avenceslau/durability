---
'@durability/tenet': patch
---

Find more RPC classes: ones that extend the result of a function (`extends withLogs(Room)`), are exported as a wrapped constant (`export const Room = instrument(RoomBase)`), or inherit through a cast, a shared package or a library's bundled declarations. Changes to inherited methods are now linked to callers of the subclass.

Upgrading can surface changes in classes that Tenet previously skipped.
