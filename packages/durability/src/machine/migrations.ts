import type { DurableMigrations } from '@durability/storage';

/**
 * Ordered SQLite migrations for durable state machines. Applied automatically
 * on construction.
 */
export const durabilityMachineMigrations = [
  {
    name: 'durability_0036_create_machines',
    // An instance's row holds XState's own persisted snapshot, which includes
    // its child actors, and timers are keyed as XState keys them.
    //
    // `live_work` repeats whether the snapshot holds a child actor that has
    // not finished, so that finding those instances does not parse every
    // snapshot. WITHOUT ROWID keeps each table a single b-tree under its
    // primary key, and neither table has an index: a transition then writes
    // one b-tree per row it changes, and the scans read only pending timers
    // and one row per instance of the channel.
    //
    // `start_id` is fresh for each start of an instance, so that one started
    // again under a deleted key gives its actions other idempotency keys.
    //
    // `durability_machine_deletions` holds one row per channel: the sequence
    // number of its latest deletion of an instance created in the same turn.
    // Such a deletion leaves no row whether it stands or is rolled back, so
    // the number is what tells the two apart.
    up: `
      CREATE TABLE durability_machines (
        channel TEXT NOT NULL,
        key TEXT NOT NULL,
        revision INTEGER NOT NULL,
        start_id TEXT NOT NULL,
        transition_index INTEGER NOT NULL,
        snapshot TEXT NOT NULL,
        live_work INTEGER NOT NULL,
        PRIMARY KEY (channel, key)
      ) WITHOUT ROWID;
      CREATE TABLE durability_machine_timers (
        channel TEXT NOT NULL,
        machine TEXT NOT NULL,
        source TEXT NOT NULL,
        timer TEXT NOT NULL,
        occurrence INTEGER,
        due_at INTEGER NOT NULL,
        PRIMARY KEY (channel, machine, source, timer)
      ) WITHOUT ROWID;
      CREATE TABLE durability_machine_deletions (
        channel TEXT NOT NULL PRIMARY KEY,
        sequence INTEGER NOT NULL
      ) WITHOUT ROWID;
    `,
    down: `
      DROP TABLE IF EXISTS durability_machine_deletions;
      DROP TABLE IF EXISTS durability_machine_timers;
      DROP TABLE IF EXISTS durability_machines;
    `,
  },
] satisfies DurableMigrations;
