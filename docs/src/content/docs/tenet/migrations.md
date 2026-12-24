---
title: Check SQLite migrations
description: Check in CI that Durable Objects can upgrade their SQLite schema, roll back to the deployed version and upgrade again.
---

When you roll back a Worker, each Durable Object it already upgraded starts the old code with the new schema. Durability then runs the stored `down` scripts of the migrations the old code doesn't know. **It can refuse to start:** `migrate()` reverts at most two migrations it doesn't know, and before `durability` 5.7.1 the built-in primitives had the same limit. So an update of the package alone can block a rollback, without any change to your own tables.

Add `--migrations` to check this before you deploy.

## Example

```sh
npx tenet check origin/main --migrations --ignore '**/*.test.ts'
```

Use the version you'd roll back to as the base. Both versions need their dependencies installed, because the rollback limit comes from the installed `durability` package. `check` installs them unless you pass `--no-install`.

You don't need to configure or annotate anything. Tenet finds your `migrate()` calls as written:

```ts
import { DurableObject } from 'cloudflare:workers';
import { migrate, type DurableMigrations } from 'durability';

const migrations = [
  {
    name: '0001_create_jobs',
    up: 'CREATE TABLE jobs (id TEXT PRIMARY KEY);',
    down: 'DROP TABLE jobs;',
  },
  {
    name: '0002_add_status',
    up: 'ALTER TABLE jobs ADD COLUMN status TEXT;',
    down: 'ALTER TABLE jobs DROP COLUMN status;',
  },
] satisfies DurableMigrations;

export class Jobs extends DurableObject {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    migrate(ctx.storage, migrations);
  }
}
```

It also checks `DurabilityScheduler.define()` and the primitives you import, such as `DurabilityFanout`. Updating from `durability` 5.2.1 to 5.7.0 adds two fanout migrations and three outbox migrations. Version 5.2.1 reverts at most two, so only the outbox blocks a rollback:

```text
Durability schema fanout (., durability_migrations)
  durability 5.2.1 -> 5.7.0
  2 added migrations

Durability schema outbox (., durability_migrations)
  durability 5.2.1 -> 5.7.0
  3 added migrations
  X Rollback: base does not know 3 applied migrations and reverts at most 2, so it refuses to start: ...
  ! Rollback also depends on stored rows: `durability_0035_create_outbox_queue` down tests them
```

To keep rollbacks possible:

- **Your own tables and custom primitives:** ship at most two migrations per deployment.
- **Built-in primitives:** deploy 5.7.1 first. It reverts any number of them, so you can roll back to it from later releases. The step to 5.7.1 itself can still be irreversible from an older version.

### Run it in CI

The base must be in the checkout, so fetch the history:

```yaml
on: pull_request

jobs:
  compatibility:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - run: npx tenet check "origin/$GITHUB_BASE_REF" --migrations --ignore '**/*.test.ts'
```

The [exit codes](/tenet/comparisons/#use-the-exit-status-in-ci) are the same as for RPC: **1** for an incompatibility and **2** for anything Tenet couldn't check. With `--format json`, the report has a `migrations` object.

## What does it check?

This check doesn't run your code. It reads each migration list from source, then runs the SQL in an empty in-memory database: base, head, base again and head again.

| Finding                               | Why it matters                                                                                     |
| ------------------------------------- | -------------------------------------------------------------------------------------------------- |
| An existing `up` changed              | Objects that already applied it keep the old schema. Add a migration instead.                      |
| A migration was removed or renamed    | The upgrade runs its `down`, which can drop data.                                                  |
| A migration isn't at the end          | Existing objects run it in a different order than new ones.                                        |
| The other version refuses to start    | It doesn't know more migrations than it reverts. Tenet reads the limit from the installed package. |
| A script fails                        | The object can't start on that version.                                                            |
| A rollback doesn't restore the schema | The old code runs against tables it doesn't expect. Column order isn't compared.                   |

Adding migrations isn't a problem in itself, and upgrades have no limit.

## What doesn't it check?

**Only the schema, not your data.** Tables are empty during the check, so it can't see that:

- A `down` refuses to run. The outbox one above fails while its queue has pending entries. Tenet marks such scripts with `!` but they don't change the exit code.
- An `up` fails on existing rows, such as a new `UNIQUE` index over duplicates or a `NOT NULL` column without a default.
- A script drops values that you still need, or old code can't read values that new code wrote.

Test those with real rows.

Tenet exits **2** instead of guessing when it finds:

- A list that isn't fully written out in TypeScript: built by a function, changed after its declaration, or loaded from `.sql` files. Constants, spreads, string concatenation and imports from other modules are fine.
- `migrate()` with a `target`, or a `migrate()` that isn't Durability's.
- An npm package outside your repository that uses Durability itself.
- `CREATE`, `ALTER` or `DROP` statements outside those lists, if they differ between the versions.
- SQL that uses other tables, virtual tables such as FTS5, temporary tables, transaction statements or most pragmas, or that runs for more than a few seconds.
- A `durability` version before 4.3, or an import it can't resolve.
- A schema that only the base migrates, or no migrations at all.

It covers one step, from base to head. Compare with older releases too if you might roll back further.
