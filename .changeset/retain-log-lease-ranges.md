---
'durability': patch
---

Keep DurabilityLog redeliveries complete and fenced across slow cold reads, concurrent flushes and discards. Failed reads no longer spend processing attempts. Discarded offsets stay discarded even when a write finishes late, and leased consumers can continue across gaps without losing the retained records.

Reject unsafe cursor offsets and malformed Unicode identifiers before SQLite can store ambiguous keys or unreadable positions.
