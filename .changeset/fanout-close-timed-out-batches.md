---
'durability': patch
---

Prevent late Fanout callbacks from automatically acknowledging timed-out messages while a sibling is being dead-lettered. Preserve each storage write's own error on retry and dead-letter handoff, even when another write hangs.
