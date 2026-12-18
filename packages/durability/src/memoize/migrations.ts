import type { DurableMigrations } from '@durability/storage';

/**
 * Ordered SQLite migrations for `durability_memos`, the memoized results that
 * {@link Durability} and {@link DurabilityAlarms} share. Applied by whichever
 * helper is constructed first.
 */
export const durabilityMemoMigrations = [
  {
    name: 'durability_0012_create_memos',
    up: `
      CREATE TABLE IF NOT EXISTS durability_memos (
        owner TEXT NOT NULL,
        key TEXT NOT NULL,
        generation_id TEXT NOT NULL,
        memo_key TEXT NOT NULL,
        result TEXT NOT NULL,
        PRIMARY KEY (owner, key, generation_id, memo_key)
      );
    `,
    down: 'DROP TABLE IF EXISTS durability_memos;',
  },
  {
    // Without a rowid the primary key is the table, so saving or deleting a
    // result writes one b-tree instead of the table and its key index.
    name: 'durability_0029_memos_without_rowid',
    up: `
      ALTER TABLE durability_memos RENAME TO durability_memos_with_rowid;
      CREATE TABLE durability_memos (
        owner TEXT NOT NULL,
        key TEXT NOT NULL,
        generation_id TEXT NOT NULL,
        memo_key TEXT NOT NULL,
        result TEXT NOT NULL,
        saved_order INTEGER NOT NULL,
        PRIMARY KEY (owner, key, generation_id, memo_key)
      ) WITHOUT ROWID;
      INSERT INTO durability_memos
      SELECT owner, key, generation_id, memo_key, result, rowid
      FROM durability_memos_with_rowid;
      DROP TABLE durability_memos_with_rowid;
    `,
    down: `
      ALTER TABLE durability_memos RENAME TO durability_memos_without_rowid;
      CREATE TABLE durability_memos (
        owner TEXT NOT NULL,
        key TEXT NOT NULL,
        generation_id TEXT NOT NULL,
        memo_key TEXT NOT NULL,
        result TEXT NOT NULL,
        PRIMARY KEY (owner, key, generation_id, memo_key)
      );
      INSERT INTO durability_memos
      SELECT owner, key, generation_id, memo_key, result
      FROM durability_memos_without_rowid
      ORDER BY saved_order;
      DROP TABLE durability_memos_without_rowid;
    `,
  },
] satisfies DurableMigrations;
