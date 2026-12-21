---
'durability': patch
---

Fix queue-mode Outbox retries so fractional `RetryAfterError` delays no longer block the queue, and respect the retry floor even when the delay policy fails, up to the existing timer limit. Editing the entry passed to `deliver` no longer changes the attempt used for settlement.

Keep the first queued value and its position when a getter stages the same key during serialization.
