---
'@durability/lint': minor
---

Add two opt-in categories and presets while keeping existing defaults unchanged:

- `opinionated-cf` (`categories['opinionated-cf']` and `./opinionated-cf.json`): `one-durable-object-per-worker`, `workflow-await-promises`, `no-zero-retries`, and `service-worker-layout`.
- `workflows` (`categories.workflows` and `./workflows.json`): `no-nested-steps`, `no-step-outer-mutation`, `no-workflow-event-mutation`, `no-nondeterminism-outside-step`, `deterministic-step-name`, `no-unsafe-promise-race`, `await-workflow-steps` (errors), and `no-console-outside-step` (warning), with automatic deduplication when overlapping rules are enabled together.
