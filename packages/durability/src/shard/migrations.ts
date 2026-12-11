import type { DurableMigrations } from '@durability/storage';

/**
 * Ordered SQLite migrations for shard split metadata owned by
 * {@link DurabilityShard}. Applied automatically on construction.
 */
export const durabilityShardMigrations = [
  {
    name: 'durability_0027_create_shard_meta',
    up: `
      CREATE TABLE IF NOT EXISTS durability_shard_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        owner_do_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'splitting')),
        split_id TEXT,
        settled_split_id TEXT
      );
    `,
    down: 'DROP TABLE IF EXISTS durability_shard_meta;',
  },
] satisfies DurableMigrations;
