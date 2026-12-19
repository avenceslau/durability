---
'durability': patch
---

Preserve operation and named alarm timeouts even when an abort listener resolves the handler. Reject memo reads from superseded attempts, including saved keys, while allowing retries to reuse earlier results. Keep a replacement operation tracked by live timers when a purged handler finishes late.
