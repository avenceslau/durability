---
'durability': minor
---

Add experimental `DurabilityKeyedAlarms` for independently scheduled, replaceable reminders with JSON payloads in a dedicated channel. Existing named alarms keep their deadlines and retry identities. Drain or purge keyed alarms before downgrading the alarm schema.
