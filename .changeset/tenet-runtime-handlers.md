---
'@durability/tenet': patch
---

Stop reporting changes to `alarm`, `webSocketMessage`, `webSocketClose` and `webSocketError` as breaking. The Workers runtime calls these handlers itself and rejects calls to them over RPC, so adding the `code` argument to `webSocketClose` can't break a caller.
