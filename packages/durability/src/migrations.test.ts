import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Durability,
  DurabilityAlarms,
  DurabilityScheduler,
  durabilityNamedAlarmMigrations,
  durabilityOperationMigrations,
  migrate,
} from './index';
import { migrateCapability } from './shared/migrations';
import { contextFor, FakeStorage } from './test-fakes';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const tableNames = (storage: FakeStorage): string[] =>
  storage.sql
    .exec<{ name: string }>(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
       ORDER BY name`
    )
    .toArray()
    .map(({ name }) => name);

const indexNames = (storage: FakeStorage, table: string): string[] =>
  storage.sql
    .exec<{ name: string }>(
      `SELECT name FROM sqlite_master
       WHERE type = 'index' AND tbl_name = ? AND name NOT LIKE 'sqlite_%'
       ORDER BY name`,
      table
    )
    .toArray()
    .map(({ name }) => name);

describe('migrations', () => {
  it('migrates each capability up and down independently', () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);

    expect(Durability.migrate(context)).toEqual({
      applied: [
        'durability_0001_create_calls',
        'durability_0002_pending_index',
        'durability_0004_calls_generation_and_created_at',
        'durability_0015_calls_channel',
        'durability_0027_calls_drop_channel_pending_index',
      ],
      rolledBack: [],
    });
    expect(tableNames(storage)).toEqual([
      'durability_calls',
      'durability_migrations',
    ]);

    expect(DurabilityAlarms.migrate(context)).toEqual({
      applied: [
        'durability_0003_create_alarms',
        'durability_0004_alarms_generation_and_created_at',
        'durability_0016_alarms_channel',
        'durability_0028_alarms_drop_channel_pending_index',
        'durability_0040_alarms_payload',
      ],
      rolledBack: [],
    });
    expect(indexNames(storage, 'durability_alarms')).toEqual([
      'durability_alarms_created_idx',
      'durability_alarms_pending_idx',
    ]);
    expect(Durability.migrate(context, 'durability_0001_create_calls')).toEqual(
      {
        applied: [],
        rolledBack: [
          'durability_0027_calls_drop_channel_pending_index',
          'durability_0015_calls_channel',
          'durability_0004_calls_generation_and_created_at',
          'durability_0002_pending_index',
        ],
      }
    );
    expect(Durability.migrate(context, null)).toEqual({
      applied: [],
      rolledBack: ['durability_0001_create_calls'],
    });
    expect(tableNames(storage)).toEqual([
      'durability_alarms',
      'durability_migrations',
    ]);

    expect(DurabilityAlarms.migrate(context, null)).toEqual({
      applied: [],
      rolledBack: [
        'durability_0040_alarms_payload',
        'durability_0028_alarms_drop_channel_pending_index',
        'durability_0016_alarms_channel',
        'durability_0004_alarms_generation_and_created_at',
        'durability_0003_create_alarms',
      ],
    });
    expect(tableNames(storage)).toEqual([]);
  });

  it('only creates the tables for the constructed helpers', () => {
    const operationsOnly = new FakeStorage();
    void new Durability({
      context: contextFor(operationsOnly),
      handlers: {
        work: async () => undefined,
      },
    });
    expect(tableNames(operationsOnly)).toEqual([
      'durability_calls',
      'durability_memos',
      'durability_migrations',
    ]);

    const alarmsOnly = new FakeStorage();
    void new DurabilityAlarms({
      context: contextFor(alarmsOnly),
      handlers: {
        cleanup: async () => undefined,
      },
    });
    expect(tableNames(alarmsOnly)).toEqual([
      'durability_alarms',
      'durability_memos',
      'durability_migrations',
    ]);
  });

  it('reads the history once per capability when the schema is current', () => {
    const storage = new FakeStorage();

    const construct = () => {
      const scheduler = new DurabilityScheduler({
        context: contextFor(storage),
      });

      return [
        new Durability({ scheduler, handlers: { work: async () => 1 } }),
        new DurabilityAlarms({
          scheduler,
          handlers: { job: async () => undefined },
        }),
      ];
    };

    construct();
    const exec = vi.spyOn(storage.sql, 'exec');

    construct();

    expect(exec.mock.calls.map(([query]) => query.trim())).toEqual([
      'SELECT name, down FROM durability_migrations WHERE capability = ?',
      'SELECT name, down FROM durability_migrations WHERE capability = ?',
      'SELECT name, down FROM durability_migrations WHERE capability = ?',
    ]);
  });

  it('migrates on construction when the stored history is stale', () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    Durability.migrate(context);
    storage.sql.exec(
      `UPDATE durability_migrations SET down = 'SELECT 1;' WHERE name = ?`,
      'durability_0002_pending_index'
    );
    storage.sql.exec('CREATE TABLE durability_future (id TEXT PRIMARY KEY)');
    storage.sql.exec(
      `INSERT INTO durability_migrations (name, capability, down)
       VALUES (?, 'operations', ?)`,
      'durability_0005_calls_future',
      'DROP TABLE durability_future;'
    );

    void new Durability({ context, handlers: { work: async () => 1 } });

    expect(tableNames(storage)).not.toContain('durability_future');
    expect(
      storage.sql
        .exec<{ down: string }>(
          'SELECT down FROM durability_migrations WHERE name = ?',
          'durability_0002_pending_index'
        )
        .toArray()[0]?.down
    ).toBe('DROP INDEX IF EXISTS durability_calls_pending_idx;');
  });

  it('finds due calls of a channel through the pending index alone', () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);

    const callIndexes = () => indexNames(storage, 'durability_calls');

    Durability.migrate(context, 'durability_0015_calls_channel');
    expect(callIndexes()).toContain('durability_calls_channel_pending_idx');

    Durability.migrate(context);
    expect(callIndexes()).toEqual([
      'durability_calls_created_idx',
      'durability_calls_pending_idx',
    ]);
    expect(
      storage.sql
        .exec<{ detail: string }>(
          `EXPLAIN QUERY PLAN
           SELECT id FROM durability_calls
           WHERE channel = ? AND status = 'pending' AND next_attempt_at <= ?
           ORDER BY next_attempt_at ASC
           LIMIT 100`,
          'default',
          0
        )
        .toArray()
        .map(({ detail }) => detail)
    ).toEqual([
      'SEARCH durability_calls USING INDEX durability_calls_pending_idx (status=? AND next_attempt_at<?)',
    ]);

    Durability.migrate(context, 'durability_0015_calls_channel');
    expect(callIndexes()).toContain('durability_calls_channel_pending_idx');
  });

  it('finds due alarms of a channel through the pending index alone', () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);

    const alarmIndexes = () => indexNames(storage, 'durability_alarms');

    DurabilityAlarms.migrate(context, 'durability_0016_alarms_channel');
    expect(alarmIndexes()).toContain('durability_alarms_channel_pending_idx');

    DurabilityAlarms.migrate(context);
    expect(alarmIndexes()).toEqual([
      'durability_alarms_created_idx',
      'durability_alarms_pending_idx',
    ]);
    expect(
      storage.sql
        .exec<{ detail: string }>(
          `EXPLAIN QUERY PLAN
           SELECT * FROM durability_alarms
           WHERE channel = ? AND status = 'pending' AND next_attempt_at <= ?
           ORDER BY next_attempt_at ASC
           LIMIT 100`,
          'default',
          0
        )
        .toArray()
        .map(({ detail }) => detail)
    ).toEqual([
      'SEARCH durability_alarms USING INDEX durability_alarms_pending_idx (status=? AND next_attempt_at<?)',
    ]);

    DurabilityAlarms.migrate(context, 'durability_0016_alarms_channel');
    expect(alarmIndexes()).toContain('durability_alarms_channel_pending_idx');
  });

  it('stamps legacy rows during migration and removes v4 columns on rollback', () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    Durability.migrate(context, 'durability_0002_pending_index');
    storage.sql.exec(
      `INSERT INTO durability_calls
        (id, operation, payload, status, attempt, next_attempt_at)
       VALUES ('legacy', 'work', '{"kind":"value","value":null}', 'pending', 0, 0)`
    );

    Durability.migrate(context);

    const migrated = storage.sql
      .exec<{ created_at: number; generation_id: string }>(
        'SELECT created_at, generation_id FROM durability_calls WHERE id = ?',
        'legacy'
      )
      .toArray()[0];

    expect(migrated?.created_at).toBeGreaterThan(0);
    expect(migrated?.generation_id).toBe('legacy:legacy');

    Durability.migrate(context, 'durability_0002_pending_index');
    expect(
      storage.sql
        .exec<{ name: string }>('PRAGMA table_info(durability_calls)')
        .toArray()
        .map(({ name }) => name)
    ).not.toContain('generation_id');
  });

  it('upgrades a v2 database in place without touching records', async () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    // Reproduce what durability 2.x left behind: workers-qb's history table,
    // the combined v4 schema, and a live record. Channels came later.
    storage.sql.exec(`
      CREATE TABLE durability_migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE,
        applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
      )
    `);

    for (const migration of [
      ...durabilityOperationMigrations.filter(
        ({ name }) =>
          name !== 'durability_0015_calls_channel' &&
          name !== 'durability_0027_calls_drop_channel_pending_index'
      ),
      ...durabilityNamedAlarmMigrations.filter(
        ({ name }) =>
          name !== 'durability_0016_alarms_channel' &&
          name !== 'durability_0028_alarms_drop_channel_pending_index' &&
          name !== 'durability_0040_alarms_payload'
      ),
    ]) {
      storage.sql.exec(migration.up);
    }

    for (const name of [
      'durability_0001_create_calls',
      'durability_0002_pending_index',
      'durability_0003_create_alarms',
      'durability_0004_generation_and_created_at',
    ]) {
      storage.sql.exec(
        'INSERT INTO durability_migrations (name) VALUES (?)',
        name
      );
    }

    storage.sql.exec(
      `INSERT INTO durability_calls
        (id, operation, payload, status, attempt, next_attempt_at,
         generation_id, created_at)
       VALUES ('kept', 'work', '{"kind":"value","value":1}', 'pending', 1, 0,
         'gen-v2', 123)`
    );

    const durability = new Durability({
      context,
      handlers: { work: async () => undefined },
    });

    void new DurabilityAlarms({
      context,
      handlers: { cleanup: async () => undefined },
    });

    expect(
      storage.sql
        .exec<{ generation_id: string; created_at: number }>(
          'SELECT generation_id, created_at FROM durability_calls WHERE id = ?',
          'kept'
        )
        .toArray()
    ).toEqual([{ generation_id: 'gen-v2', created_at: 123 }]);
    expect(
      storage.sql
        .exec<{ name: string; capability: string | null }>(
          'SELECT name, capability FROM durability_migrations ORDER BY id'
        )
        .toArray()
    ).toEqual([
      { name: 'durability_0001_create_calls', capability: 'operations' },
      { name: 'durability_0002_pending_index', capability: 'operations' },
      { name: 'durability_0003_create_alarms', capability: 'namedAlarms' },
      { name: 'durability_0004_generation_and_created_at', capability: null },
      {
        name: 'durability_0004_calls_generation_and_created_at',
        capability: 'operations',
      },
      {
        name: 'durability_0004_alarms_generation_and_created_at',
        capability: 'namedAlarms',
      },
      { name: 'durability_0015_calls_channel', capability: 'operations' },
      {
        name: 'durability_0027_calls_drop_channel_pending_index',
        capability: 'operations',
      },
      { name: 'durability_0012_create_memos', capability: 'memos' },
      { name: 'durability_0029_memos_without_rowid', capability: 'memos' },
      { name: 'durability_0016_alarms_channel', capability: 'namedAlarms' },
      {
        name: 'durability_0028_alarms_drop_channel_pending_index',
        capability: 'namedAlarms',
      },
      { name: 'durability_0040_alarms_payload', capability: 'namedAlarms' },
    ]);
    expect(Durability.migrate(context)).toEqual({
      applied: [],
      rolledBack: [],
    });
    await expect(durability.work.getResult('kept')).resolves.toMatchObject({
      status: 'pending',
      attempt: 1,
    });
  });

  it('translates the combined v2 history without re-running migrations', () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    Durability.migrate(context);
    DurabilityAlarms.migrate(context);
    storage.sql.exec(
      `DELETE FROM durability_migrations
       WHERE name IN (?, ?)`,
      'durability_0004_calls_generation_and_created_at',
      'durability_0004_alarms_generation_and_created_at'
    );
    storage.sql.exec(
      'INSERT INTO durability_migrations (name) VALUES (?)',
      'durability_0004_generation_and_created_at'
    );

    expect(Durability.migrate(context)).toEqual({
      applied: [],
      rolledBack: [],
    });
    expect(DurabilityAlarms.migrate(context)).toEqual({
      applied: [],
      rolledBack: [],
    });
    expect(
      storage.sql
        .exec<{ name: string }>(
          'SELECT name FROM durability_migrations ORDER BY name'
        )
        .toArray()
        .map(({ name }) => name)
    ).toEqual([
      'durability_0001_create_calls',
      'durability_0002_pending_index',
      'durability_0003_create_alarms',
      'durability_0004_alarms_generation_and_created_at',
      'durability_0004_calls_generation_and_created_at',
      'durability_0004_generation_and_created_at',
      'durability_0015_calls_channel',
      'durability_0016_alarms_channel',
      'durability_0027_calls_drop_channel_pending_index',
      'durability_0028_alarms_drop_channel_pending_index',
      'durability_0040_alarms_payload',
    ]);
  });

  it('reverts migrations recorded by a newer version on downgrade', () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    Durability.migrate(context);
    storage.sql.exec('CREATE TABLE durability_future (id TEXT PRIMARY KEY)');
    storage.sql.exec(
      `INSERT INTO durability_migrations (name, capability, down)
       VALUES (?, 'operations', ?)`,
      'durability_0005_calls_future',
      'DROP TABLE durability_future;'
    );

    expect(Durability.migrate(context)).toEqual({
      applied: [],
      rolledBack: ['durability_0005_calls_future'],
    });
    expect(tableNames(storage)).not.toContain('durability_future');
    expect(
      storage.sql
        .exec<{ down: string }>(
          'SELECT down FROM durability_migrations WHERE name = ?',
          'durability_0002_pending_index'
        )
        .toArray()[0]?.down
    ).toBe('DROP INDEX IF EXISTS durability_calls_pending_idx;');
  });

  it('round-trips pending calls across all later operations migrations', () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    const initial = durabilityOperationMigrations.slice(0, 1);

    const later = durabilityOperationMigrations
      .slice(1)
      .map(({ name }) => name);

    migrateCapability(storage, 'operations', initial, undefined);
    storage.sql.exec(
      `INSERT INTO durability_calls
       (id, operation, payload, status, next_attempt_at)
       VALUES ('invoice', 'send', '{}', 'pending', 123)`
    );

    expect(Durability.migrate(context).applied).toEqual(later);
    expect(
      migrateCapability(storage, 'operations', initial, undefined).rolledBack
    ).toEqual([...later].reverse());
    expect(
      storage.sql
        .exec('SELECT id, status, next_attempt_at FROM durability_calls')
        .toArray()
    ).toEqual([{ id: 'invoice', status: 'pending', next_attempt_at: 123 }]);
    expect(Durability.migrate(context).applied).toEqual(later);
  });

  it('applies a batch of migrations atomically', () => {
    const storage = new FakeStorage();

    const migrations = [
      {
        name: 'test_0001',
        up: 'CREATE TABLE test_one (id TEXT);',
        down: 'DROP TABLE test_one;',
      },
      {
        name: 'test_0002',
        up: 'CREATE TABLE test_two (id TEXT) INVALID SQL;',
        down: 'DROP TABLE test_two;',
      },
    ];

    expect(() =>
      migrateCapability(storage, 'operations', migrations, undefined)
    ).toThrow(/syntax error/);
    expect(tableNames(storage)).toEqual([]);
  });

  it('keeps a future migration when the rest of the batch fails', () => {
    const storage = new FakeStorage();
    const context = contextFor(storage);
    Durability.migrate(context);
    storage.sql.exec('CREATE TABLE durability_future (id TEXT PRIMARY KEY)');
    storage.sql.exec(
      `INSERT INTO durability_migrations (name, capability, down)
       VALUES (?, 'operations', ?)`,
      'durability_0005_calls_future',
      'DROP TABLE durability_future;'
    );

    expect(() =>
      migrateCapability(
        context.storage,
        'operations',
        [
          ...durabilityOperationMigrations,
          {
            name: 'durability_0006_calls_broken',
            up: 'NOT SQL;',
            down: 'SELECT 1;',
          },
        ],
        undefined
      )
    ).toThrow(/syntax error/);
    expect(tableNames(storage)).toContain('durability_future');
    expect(
      storage.sql
        .exec<{ name: string }>(
          'SELECT name FROM durability_migrations WHERE name = ?',
          'durability_0005_calls_future'
        )
        .toArray()
    ).toHaveLength(1);
  });

  it('refreshes stored down scripts only for migrations applied earlier', () => {
    const storage = new FakeStorage();

    const migration = {
      name: 'test_0001',
      up: 'CREATE TABLE test_one (id TEXT);',
      down: 'DROP TABLE test_one;',
    };

    const exec = vi.spyOn(storage.sql, 'exec');

    const refreshes = () =>
      exec.mock.calls.filter(([query]) => query.includes('SET down')).length;

    const migrateTest = (target: (typeof migration)[]) =>
      migrateCapability(
        contextFor(storage).storage,
        'operations',
        target,
        undefined
      );

    migrateTest([migration]);
    expect(refreshes()).toBe(0);

    migrateTest([
      {
        ...migration,
        down: 'DROP TABLE IF EXISTS test_one;',
      },
    ]);
    expect(refreshes()).toBe(1);
    expect(
      storage.sql
        .exec("SELECT down FROM durability_migrations WHERE name = 'test_0001'")
        .toArray()[0]?.['down']
    ).toBe('DROP TABLE IF EXISTS test_one;');
  });
});

describe('migrate', () => {
  const jobsMigrations = [
    {
      name: '0001_create_jobs',
      up: 'CREATE TABLE jobs (id TEXT PRIMARY KEY);',
      down: 'DROP TABLE jobs;',
    },
    {
      name: '0002_add_jobs_status',
      up: "ALTER TABLE jobs ADD COLUMN status TEXT NOT NULL DEFAULT 'queued';",
      down: 'ALTER TABLE jobs DROP COLUMN status;',
    },
  ];

  it('tracks application migrations apart from durability history', () => {
    const storage = new FakeStorage();
    Durability.migrate(contextFor(storage));

    expect(migrate(storage, jobsMigrations)).toEqual({
      applied: ['0001_create_jobs', '0002_add_jobs_status'],
      rolledBack: [],
    });
    expect(migrate(storage, jobsMigrations)).toEqual({
      applied: [],
      rolledBack: [],
    });
    expect(tableNames(storage)).toEqual([
      'durability_calls',
      'durability_migrations',
      'jobs',
      'schema_migrations',
    ]);
    expect(
      storage.sql
        .exec('SELECT COUNT(*) AS count FROM durability_migrations')
        .toArray()[0]?.['count']
    ).toBe(5);
  });

  it('moves to a target and drops its history table once empty', () => {
    const storage = new FakeStorage();
    migrate(storage, jobsMigrations, { table: 'app_history' });

    expect(
      migrate(storage, jobsMigrations, {
        table: 'app_history',
        target: '0001_create_jobs',
      })
    ).toEqual({ applied: [], rolledBack: ['0002_add_jobs_status'] });
    expect(
      migrate(storage, jobsMigrations, {
        table: 'app_history',
        target: null,
      })
    ).toEqual({ applied: [], rolledBack: ['0001_create_jobs'] });
    expect(tableNames(storage)).toEqual([]);
  });

  it('reverts migrations an application downgrade does not know', () => {
    const storage = new FakeStorage();
    migrate(storage, jobsMigrations);

    expect(migrate(storage, jobsMigrations.slice(0, 1))).toEqual({
      applied: [],
      rolledBack: ['0002_add_jobs_status'],
    });
    expect(
      storage.sql
        .exec<{ name: string }>(`SELECT name FROM pragma_table_info('jobs')`)
        .toArray()
        .map(({ name }) => name)
    ).toEqual(['id']);
  });

  it('refuses to revert more than two unknown application migrations', () => {
    const storage = new FakeStorage();

    const migrations = [
      ...jobsMigrations,
      {
        name: '0003_index_status',
        up: 'CREATE INDEX jobs_status ON jobs(status);',
        down: 'DROP INDEX jobs_status;',
      },
    ];

    migrate(storage, migrations);

    expect(() => migrate(storage, [])).toThrow(
      'refusing to revert more than 2'
    );
    expect(indexNames(storage, 'jobs')).toEqual(['jobs_status']);
    expect(migrate(storage, migrations.slice(0, 1)).rolledBack).toEqual([
      '0003_index_status',
      '0002_add_jobs_status',
    ]);
  });

  it('leaves the schema unchanged when a batch after a downgrade fails', () => {
    const storage = new FakeStorage();
    const [createJobs] = jobsMigrations;

    const createRuns = {
      name: '0002_create_runs',
      up: 'CREATE TABLE runs (id TEXT);',
      down: 'DROP TABLE runs;',
    };

    const broken = {
      name: '0003_broken',
      up: 'NOT SQL;',
      down: 'SELECT 1;',
    };

    migrate(storage, [createJobs!, createRuns]);
    storage.sql.exec("INSERT INTO runs (id) VALUES ('kept')");

    expect(() => migrate(storage, [createJobs!, broken])).toThrow(
      /syntax error/
    );
    expect(tableNames(storage)).toEqual(['jobs', 'runs', 'schema_migrations']);
    expect(storage.sql.exec('SELECT id FROM runs').toArray()).toEqual([
      { id: 'kept' },
    ]);
    expect(
      storage.sql
        .exec<{ name: string }>(
          'SELECT name FROM schema_migrations ORDER BY id'
        )
        .toArray()
        .map(({ name }) => name)
    ).toEqual(['0001_create_jobs', '0002_create_runs']);
  });

  it('reads the history once without opening a transaction when already current', () => {
    const storage = new FakeStorage();
    migrate(storage, jobsMigrations);

    const exec = vi.spyOn(storage.sql, 'exec');
    const transactionSync = vi.spyOn(storage, 'transactionSync');

    expect(migrate(storage, jobsMigrations)).toEqual({
      applied: [],
      rolledBack: [],
    });
    expect(transactionSync).not.toHaveBeenCalled();
    expect(exec.mock.calls.map(([query]) => query.trim())).toEqual([
      'SELECT capability, name, down FROM schema_migrations',
    ]);
  });

  it('falls back to a transaction for legacy null capabilities, updated down scripts and unknown targets', () => {
    const storage = new FakeStorage();
    migrate(storage, jobsMigrations);

    storage.sql.exec('UPDATE schema_migrations SET capability = NULL');

    const transactionSync = vi.spyOn(storage, 'transactionSync');
    expect(migrate(storage, jobsMigrations)).toEqual({
      applied: [],
      rolledBack: [],
    });
    expect(transactionSync).toHaveBeenCalledTimes(1);
    expect(
      storage.sql
        .exec<{ capability: string | null }>(
          'SELECT DISTINCT capability FROM schema_migrations'
        )
        .toArray()
    ).toEqual([{ capability: 'schema' }]);

    transactionSync.mockClear();

    const updatedDown = [
      {
        ...jobsMigrations[0]!,
        down: 'DROP TABLE IF EXISTS jobs;',
      },
      jobsMigrations[1]!,
    ];

    expect(migrate(storage, updatedDown)).toEqual({
      applied: [],
      rolledBack: [],
    });
    expect(transactionSync).toHaveBeenCalledTimes(1);
    expect(
      storage.sql
        .exec<{ down: string | null }>(
          "SELECT down FROM schema_migrations WHERE name = '0001_create_jobs'"
        )
        .one().down
    ).toBe('DROP TABLE IF EXISTS jobs;');

    expect(() =>
      migrate(storage, updatedDown, { target: '9999_missing' })
    ).toThrow(/Unknown "schema_migrations" migration target "9999_missing"/);
  });

  it('rejects a history table it cannot safely name', () => {
    const storage = new FakeStorage();

    expect(() =>
      migrate(storage, jobsMigrations, {
        table: 'jobs; DROP TABLE x',
      })
    ).toThrow('Invalid schema migration table');
    expect(() =>
      migrate(storage, jobsMigrations, {
        table: 'durability_migrations',
      })
    ).toThrow('Invalid schema migration table');
  });
});
