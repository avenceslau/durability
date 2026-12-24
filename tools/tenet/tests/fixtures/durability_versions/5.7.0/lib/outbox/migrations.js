/**
 * Ordered SQLite migrations for outbox channels. Applied automatically on
 * construction.
 */
export const durabilityOutboxMigrations = [
    {
        name: 'durability_0006_create_outbox',
        up: `
      CREATE TABLE IF NOT EXISTS durability_outbox (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        entry_key TEXT NOT NULL,
        version INTEGER NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending')),
        attempt INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        last_error TEXT,
        last_error_name TEXT,
        created_at INTEGER NOT NULL,
        generation_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS durability_outbox_due_idx
      ON durability_outbox (channel, status, next_attempt_at, version);
      CREATE INDEX IF NOT EXISTS durability_outbox_pending_idx
      ON durability_outbox (status, next_attempt_at);
      CREATE INDEX IF NOT EXISTS durability_outbox_created_idx
      ON durability_outbox (created_at);
      CREATE TABLE IF NOT EXISTS durability_outbox_seq (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        next_version INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO durability_outbox_seq (id, next_version) VALUES (1, 1);
    `,
        down: `
      DROP INDEX IF EXISTS durability_outbox_due_idx;
      DROP INDEX IF EXISTS durability_outbox_pending_idx;
      DROP INDEX IF EXISTS durability_outbox_created_idx;
      DROP TABLE IF EXISTS durability_outbox;
      DROP TABLE IF EXISTS durability_outbox_seq;
    `,
    },
    {
        // No query reads this index, and every stage and acknowledgement
        // rewrote its pages.
        name: 'durability_0030_outbox_drop_created_index',
        up: `
      DROP INDEX IF EXISTS durability_outbox_created_idx;
    `,
        down: `
      CREATE INDEX IF NOT EXISTS durability_outbox_created_idx
      ON durability_outbox (created_at);
    `,
    },
    {
        // Every index entry is one more row written by each stage, claim, retry
        // and acknowledgement. The table holds only the newest unacknowledged
        // version of each key, so the queries that used the indexes, a channel's
        // due rows and the scheduler's earliest pending time, scan few rows
        // without them, and a channel's rows are one range of the primary key.
        // No query reads the created_at index, so rolling back does not
        // recreate it.
        name: 'durability_0034_outbox_without_rowid',
        up: `
      ALTER TABLE durability_outbox RENAME TO durability_outbox_with_rowid;
      CREATE TABLE durability_outbox (
        id TEXT NOT NULL,
        channel TEXT NOT NULL,
        entry_key TEXT NOT NULL,
        version INTEGER NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending')),
        attempt INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        last_error TEXT,
        last_error_name TEXT,
        created_at INTEGER NOT NULL,
        generation_id TEXT NOT NULL,
        PRIMARY KEY (channel, id)
      ) WITHOUT ROWID;
      INSERT INTO durability_outbox
        (id, channel, entry_key, version, payload, status, attempt,
         next_attempt_at, last_error, last_error_name, created_at, generation_id)
      SELECT id, channel, entry_key, version, payload, status, attempt,
        next_attempt_at, last_error, last_error_name, created_at, generation_id
      FROM durability_outbox_with_rowid;
      DROP TABLE durability_outbox_with_rowid;
    `,
        down: `
      ALTER TABLE durability_outbox RENAME TO durability_outbox_without_rowid;
      CREATE TABLE durability_outbox (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        entry_key TEXT NOT NULL,
        version INTEGER NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending')),
        attempt INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        last_error TEXT,
        last_error_name TEXT,
        created_at INTEGER NOT NULL,
        generation_id TEXT NOT NULL
      );
      INSERT INTO durability_outbox
        (id, channel, entry_key, version, payload, status, attempt,
         next_attempt_at, last_error, last_error_name, created_at, generation_id)
      SELECT id, channel, entry_key, version, payload, status, attempt,
        next_attempt_at, last_error, last_error_name, created_at, generation_id
      FROM durability_outbox_without_rowid;
      DROP TABLE durability_outbox_without_rowid;
      CREATE INDEX durability_outbox_due_idx
      ON durability_outbox (channel, status, next_attempt_at, version);
      CREATE INDEX durability_outbox_pending_idx
      ON durability_outbox (status, next_attempt_at);
    `,
    },
    {
        // The entries of channels in queue mode, apart from replace mode's,
        // because the two are read differently: a replaceable value by its key,
        // a queued entry as the head of its channel. The primary key is the one
        // index the table needs, so a stage writes one row. Positions and keys
        // are reused once a stage rolls back, so a random generation_id tells a
        // committed stage from a rolled-back one at the same position.
        name: 'durability_0035_create_outbox_queue',
        up: `
      CREATE TABLE IF NOT EXISTS durability_outbox_queue (
        channel TEXT NOT NULL,
        position INTEGER NOT NULL,
        entry_key TEXT NOT NULL,
        payload TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        last_error TEXT,
        last_error_name TEXT,
        created_at INTEGER NOT NULL,
        generation_id TEXT NOT NULL,
        PRIMARY KEY (channel, position)
      ) WITHOUT ROWID;
    `,
        down: `
      CREATE TABLE durability_outbox_queue_guard (
        pending INTEGER CONSTRAINT cannot_downgrade_pending_outbox_queue CHECK (pending = 0)
      );
      INSERT INTO durability_outbox_queue_guard
      SELECT 1 FROM durability_outbox_queue LIMIT 1;
      DROP TABLE durability_outbox_queue_guard;
      DROP TABLE durability_outbox_queue;
    `,
    },
];
