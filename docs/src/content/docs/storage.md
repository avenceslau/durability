---
title: Storage & migrations
description: Evolve your Durable Object's own SQLite tables with reversible migrations, move them to a target, and manage Durability's schemas.
---

`migrate` is exported from `durability`; the `DurableMigrations` type is exported from both `durability` and `@durability/storage`. The full rules, including how older code reverts newer migrations, are in the [migrations reference](/reference/migrations/), and the type is documented in the [storage types reference](/reference/storage/).

## When should you use it?

Use `migrate` when your Durable Object keeps its own SQLite tables next to Durability's and their schema changes between deploys: adding a table, adding a column, or rolling a change back after a bad release.

Choose it when:

- Your application owns tables in `ctx.storage.sql` and needs each deploy to move them to a known schema.
- You need to roll back by naming an earlier migration, rather than writing a one-off cleanup.
- A library you write ships tables inside someone else's Durable Object and needs its own migration history.

Durability's helpers migrate their own tables when they are constructed; to move or remove one deliberately, see [Durability's own schemas](#durabilitys-own-schemas).

Choose something simpler when:

- **The object stores a few values, not tables:** use the key-value storage API (`ctx.storage.get` and `put`), which needs no schema.
- **You run your own SQL migration tool already:** keep it, but give it a history table other than `durability_migrations`.

## Example

Declare the class as SQLite-backed in Wrangler, list the migrations with both directions, and run them in the constructor:

```jsonc
{
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Jobs"] }],
}
```

```ts
import { DurableObject } from 'cloudflare:workers';
import { migrate, type DurableMigrations } from 'durability';

const migrations = [
  {
    name: '0001_create_jobs',
    up: 'CREATE TABLE jobs (id TEXT PRIMARY KEY, payload TEXT NOT NULL);',
    down: 'DROP TABLE jobs;',
  },
  {
    name: '0002_add_jobs_status',
    up: "ALTER TABLE jobs ADD COLUMN status TEXT NOT NULL DEFAULT 'queued';",
    down: 'ALTER TABLE jobs DROP COLUMN status;',
  },
] satisfies DurableMigrations;

export class Jobs extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    migrate(ctx.storage, migrations);
  }
}
```

To roll back the status column, deploy with a target instead of changing the list:

```ts
migrate(ctx.storage, migrations, { target: '0001_create_jobs' });
// → { applied: [], rolledBack: ['0002_add_jobs_status'] }
```

**Expected behavior:**

- On first load `migrate` applies both migrations in order and returns `{ applied: ['0001_create_jobs', '0002_add_jobs_status'], rolledBack: [] }`; on later loads it changes nothing.
- The history is kept in `schema_migrations` (pass `table` to choose another name), apart from Durability's `durability_migrations`, so the two never mix.
- `target` moves the schema to exactly that migration, applying or reverting as needed; `target: null` reverts every migration and drops the history table.
- Each call applies or reverts its batch in one synchronous transaction: if a statement fails, the schema stays as it was.

## Why does it exist?

A Durable Object's SQLite database lives as long as the object, across every deploy. Without a migration history, each constructor has to guess which tables and columns already exist, a rollback needs hand-written SQL run at the right moment, and a library's tables can collide with the application's bookkeeping.

**What it guarantees:**

- **Reversible by construction:** `DurableMigrations` requires a stable `name`, an `up`, and a `down` for every entry, so every applied migration can be undone.
- **Downgrades:** each history row stores its `down` script. Built-in primitives can revert any number of unknown migrations, newest first. For application tables and custom primitives, `migrate` rejects the entire batch if more than two migrations are unknown.
- **Separate histories:** each migration list records its history in its own table, so application, library, and Durability schemas move independently.

**Where those guarantees stop:**

- **`down` must really undo `up`:** the scripts are run as written; reverting a migration that created a table deletes its rows.
- **Names are permanent:** renaming or reordering an applied migration makes it look like a new one.
- **Durability's channel migrations refuse data loss:** reverting a helper's channel migration fails while it holds records on a channel other than `default`.
- **Static `CREATE TABLE` outside a migration list is not checked at runtime:** the [`durability-migrations-only`](/lint/) lint rule reports it.

## Durability's own schemas

Each helper tracks its tables in `durability_migrations` and exposes a static `migrate(context, target?)`, such as `Durability.migrate(this.ctx, 'durability_0001_create_calls')` or `DurabilityAlarms.migrate(this.ctx, null)`. See the [migrations reference](/reference/migrations/#explicit-migrations) for which tables each helper owns and how shared tables like `durability_memos` are kept.
