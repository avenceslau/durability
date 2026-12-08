import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const pluginPath = fileURLToPath(new URL('./index.ts', import.meta.url));
const oxlintPath = resolve(process.cwd(), 'node_modules/.bin/oxlint');

const lint = (source: string, rule: string) => {
  const directory = mkdtempSync(join(tmpdir(), 'durability-lint-'));
  const sourcePath = join(directory, 'fixture.ts');
  const configPath = join(directory, '.oxlintrc.json');
  writeFileSync(sourcePath, source);
  writeFileSync(
    configPath,
    JSON.stringify({
      jsPlugins: [{ name: 'durability', specifier: pluginPath }],
      rules: {
        'no-unused-vars': 'off',
        [`durability/${rule}`]: 'error',
      },
    })
  );

  try {
    const result = spawnSync(
      oxlintPath,
      ['--config', configPath, '--format', 'unix', sourcePath],
      { encoding: 'utf8' }
    );

    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

describe('alarm-runner-only', () => {
  it('accepts a delegating durability alarm runner', () => {
    const result = lint(
      `
        class Example {
          durability = createDurability();
          alarm(alarmInfo?: AlarmInvocationInfo) {
            return this.durability.alarm(alarmInfo);
          }
        }
      `,
      'alarm-runner-only'
    );

    expect(result).toEqual({ status: 0, output: '' });
  });

  it('rejects additional alarm runner code', () => {
    const result = lint(
      `
        class Example {
          durability = createDurability();
          alarm(alarmInfo?: AlarmInvocationInfo) {
            console.log('running');
            return this.durability.alarm(alarmInfo);
          }
        }
      `,
      'alarm-runner-only'
    );

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'A durability alarm runner must only return the durability alarm handler'
    );
  });

  it('accepts delegation to a shared DurabilityScheduler', () => {
    const result = lint(
      `
        class Example {
          private readonly scheduler = new DurabilityScheduler({ context: this.ctx });
          private readonly jobs = new Durability({ scheduler: this.scheduler, handlers: {} });
          private readonly alarms = new DurabilityAlarms({ scheduler: this.scheduler, handlers: {} });
          alarm(alarmInfo?: AlarmInvocationInfo) {
            return this.scheduler.alarm(alarmInfo);
          }
        }
      `,
      'alarm-runner-only'
    );

    expect(result).toEqual({ status: 0, output: '' });
  });

  it('requires delegation for a fanout capability', () => {
    const source = `class App {
      fanout = new DurabilityFanout({ context: this.ctx, targets: {} });
      alarm(info) { return this.fanout.alarm(info); }
    }`;

    expect(lint(source, 'alarm-runner-only').status).toBe(0);
    expect(
      lint(
        source.replace('this.fanout.alarm(info)', 'this.other.alarm(info)'),
        'alarm-runner-only'
      ).status
    ).toBe(1);
  });

  it('rejects alarm runners that bypass the attached helper', () => {
    const result = lint(
      `
        class Example {
          private readonly alarms = new DurabilityAlarms({ context: this.ctx, handlers: {} });
          alarm(alarmInfo?: AlarmInvocationInfo) {
            return this.other.alarm(alarmInfo);
          }
        }
      `,
      'alarm-runner-only'
    );

    expect(result.status).toBe(1);
  });
  it('rejects a durability class without an alarm runner', () => {
    const result = lint(
      `
        class Example {
          durability = createDurability();
        }
      `,
      'alarm-runner-only'
    );

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'A class using createDurability must delegate alarm() directly to durability.alarm(alarmInfo).'
    );
  });

  it.each([
    `
      import { Durability as Jobs } from 'durability';
      class Example {
        jobs = new Jobs({ context: this.ctx, handlers: {} });
      }
    `,
    `
      import * as durability from 'durability';
      class Example {
        alarms = new durability.DurabilityAlarms({ context: this.ctx, handlers: {} });
      }
    `,
    `
      class Example {
        jobs = new Jobs({ context: this.ctx, handlers: {} });
      }
      import { Durability as Jobs } from 'durability';
    `,
  ])('rejects a helper constructed through an aliased import', (source) => {
    const result = lint(source, 'alarm-runner-only');

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'A class using createDurability must delegate alarm() directly to durability.alarm(alarmInfo).'
    );
  });

  it.each([
    `
      import { Durability as Jobs } from 'other-package';
      class Example {
        jobs = new Jobs({ context: this.ctx, handlers: {} });
      }
    `,
    `
      import * as durability from 'durability';
      class Example {
        log = new durability.DurabilityLog({ context: this.ctx });
      }
    `,
    `
      import { Durability as Jobs } from 'durability';
      function build(Jobs: new (options: object) => object) {
        return class Example {
          jobs = new Jobs({});
        };
      }
    `,
  ])('ignores a constructor that is not an imported helper', (source) => {
    const result = lint(source, 'alarm-runner-only');

    expect(result).toEqual({ status: 0, output: '' });
  });

  it.each(['setAlarm', 'deleteAlarm'])(
    'rejects direct %s calls in a durability class',
    (method) => {
      const result = lint(
        `
          class Example {
            durability = createDurability();
            alarm(alarmInfo?: AlarmInvocationInfo) {
              return this.durability.alarm(alarmInfo);
            }
            schedule() {
              return this.ctx.storage.${method}(1000);
            }
          }
        `,
        'alarm-runner-only'
      );

      expect(result.status).toBe(1);
      expect(result.output).toContain(
        'A class using createDurability must schedule logical alarms through durability named alarms instead of calling setAlarm() or deleteAlarm().'
      );
    }
  );

  it('rejects transaction alarm writes in a durability class', () => {
    const result = lint(
      `
        class Example {
          durability = createDurability();
          alarm(alarmInfo?: AlarmInvocationInfo) {
            return this.durability.alarm(alarmInfo);
          }
          schedule() {
            return this.ctx.storage.transaction((transaction) => {
              transaction.setAlarm(1000);
            });
          }
        }
      `,
      'alarm-runner-only'
    );

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'A class using createDurability must schedule logical alarms through durability named alarms instead of calling setAlarm() or deleteAlarm().'
    );
  });

  it('accepts named logical alarms in a durability class', () => {
    const result = lint(
      `
        class Example {
          durability = createDurability();
          alarm(alarmInfo?: AlarmInvocationInfo) {
            return this.durability.alarm(alarmInfo);
          }
          schedule() {
            return this.durability.alarm.cleanup(1000);
          }
        }
      `,
      'alarm-runner-only'
    );

    expect(result).toEqual({ status: 0, output: '' });
  });

  it('ignores physical alarm calls in classes without durability', () => {
    const result = lint(
      `
        class Example {
          alarm() {
            return this.ctx.storage.setAlarm(1000);
          }
        }
      `,
      'alarm-runner-only'
    );

    expect(result).toEqual({ status: 0, output: '' });
  });

  it('rejects physical alarm calls through functions declared outside the class', () => {
    const result = lint(
      `
        const arm = (storage: DurableObjectStorage) => storage.setAlarm(1000);

        class Example {
          durability = createDurability();
          alarm(alarmInfo?: AlarmInvocationInfo) {
            return this.durability.alarm(alarmInfo);
          }
          schedule() {
            return arm(this.ctx.storage);
          }
        }
      `,
      'alarm-runner-only'
    );

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'arm() calls setAlarm() or deleteAlarm(); a class using createDurability must schedule logical alarms'
    );
  });
});

describe('transform-next-once', () => {
  it.each([
    `
      defineTransform().caller((_options) => async ({ next }) => next());
    `,
    `
      defineTransform()
        .caller((_options) => async ({ next: proceed }) => proceed())
        .callee((_options) => async ({ next }) => next());
    `,
    `
      async function handler({ next } = createContext()) {
        function invoke(next: () => Promise<unknown>) {
          return Promise.all([next(), next()]);
        }
        invoke(createCallback());
        return next();
      }
    `,
    `
      defineTransform().caller((_options) => async (transformContext) =>
        transformContext.next()
      );
    `,
  ])('accepts transforms that call next once', (source) => {
    const result = lint(source, 'transform-next-once');

    expect(result).toEqual({ status: 0, output: '' });
  });

  it('ignores context-style access outside an inline transform', () => {
    const result = lint(
      `
        async function unrelated(iterator: { next: () => Promise<unknown> }) {
          await iterator.next();
          return iterator.next();
        }
      `,
      'transform-next-once'
    );

    expect(result).toEqual({ status: 0, output: '' });
  });

  it.each([
    `
      defineTransform().caller((_options) => async ({ next }) => {
        await next();
        return next();
      });
    `,
    `
      defineTransform().callee((_options) => async ({ next: proceed }) =>
        Promise.all([proceed(), proceed()])
      );
    `,
    `
      defineTransform().caller((_options) => async ({ next }) => {
        const pending = Promise.resolve().then(() => next());
        await next();
        return pending;
      });
    `,
    `
      defineTransform().caller((_options) => async (transformContext) => {
        await transformContext.next();
        return transformContext.next();
      });
    `,
    `
      defineTransform().caller((_options) => async ({ next }) => {
        const proceed = next;
        await proceed();
        return proceed();
      });
    `,
    `
      defineTransform().caller((_options) => async ({ next }) => {
        if (condition) {
          return next();
        }
        return next();
      });
    `,
  ])('rejects transforms that call next more than once', (source) => {
    const result = lint(source, 'transform-next-once');

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'A transform must not call next() more than once.'
    );
  });
});

describe('durability-migrations-only', () => {
  it('accepts the durability migration table', () => {
    const result = lint(
      `
        import { DOQB } from 'workers-qb';
        const qb = new DOQB(storage.sql);
        qb.migrations({
          migrations,
          tableName: 'durability_migrations',
        });
      `,
      'durability-migrations-only'
    );

    expect(result).toEqual({ status: 0, output: '' });
  });

  it.each([
    `
      import type { DurableMigrations } from '@durability/storage';
      const migrations = [{
        name: '0001_create_jobs',
        up: \`CREATE TABLE jobs (id TEXT PRIMARY KEY);\`,
        down: 'DROP TABLE jobs;',
      }] satisfies DurableMigrations;
    `,
    `
      import type { DurableMigrations as MigrationList } from '@durability/storage';
      const migrations: MigrationList = [{
        name: '0001_create_jobs',
        up: 'create table jobs (id TEXT PRIMARY KEY);',
        down: 'DROP TABLE jobs;',
      }];
    `,
    `
      import type { DurableMigrations as MigrationList } from '@durability/storage';
      const migrations = [{
        name: '0001_create_jobs',
        up: 'CREATE ' + ('TEMP ' + 'TABLE jobs (id TEXT);'),
        down: \`CREATE \${'TEMP' + 'ORARY'}   TABLE backup (id TEXT);\`,
      }] satisfies MigrationList;
    `,
    `
      import { migrate, type DurableMigrations } from 'durability';
      const migrations: DurableMigrations = [{
        name: '0001_create_jobs',
        up: 'CREATE TABLE jobs (id TEXT PRIMARY KEY);',
        down: 'DROP TABLE jobs;',
      }];
    `,
    `
      import type { DurableMigrations as MigrationList } from 'durability';
      const migrations = [{
        name: '0001_create_jobs',
        up: 'CREATE TABLE jobs (id TEXT PRIMARY KEY);',
        down: 'DROP TABLE jobs;',
      }] satisfies MigrationList;
    `,
  ])('accepts tables declared in durable migrations', (source) => {
    const result = lint(source, 'durability-migrations-only');

    expect(result).toEqual({ status: 0, output: '' });
  });

  it.each([
    `
      class Example {
        constructor(readonly ctx: DurableObjectState) {
          ctx.storage.sql.exec(\`CREATE TABLE jobs (id TEXT PRIMARY KEY);\`);
        }
      }
    `,
    `
      import type { Migration } from 'workers-qb';
      const migrations: Migration[] = [{
        name: '0001_create_jobs',
        sql: 'CREATE TABLE jobs (id TEXT PRIMARY KEY);',
      }];
    `,
    `
      import type { DurableMigrations as MigrationList } from '@durability/storage';
      function applicationMigrations() {
        type MigrationList = Array<{ sql: string }>;
        const migrations: MigrationList = [{
          sql: 'CREATE TABLE jobs (id TEXT PRIMARY KEY);',
        }];
        return migrations;
      }
    `,
  ])('rejects tables outside durable migrations', (source) => {
    const result = lint(source, 'durability-migrations-only');

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'CREATE TABLE statements must be declared in DurableMigrations.'
    );
  });

  it.each([
    `'CREATE ' + ('TABLE ' + 'jobs (id TEXT PRIMARY KEY);');`,
    '`CREATE ${`TEMP`}\n\tTABLE jobs (id TEXT PRIMARY KEY);`;',
    '`create ${"TEMP" + "ORARY"} table jobs (id TEXT PRIMARY KEY);`;',
    "('CREATE ' as const) + ('TABLE jobs (id TEXT PRIMARY KEY);' as const);",
  ])('reports the outermost static SQL expression once', (source) => {
    const result = lint(source, 'durability-migrations-only');

    expect(result.status).toBe(1);
    expect(
      result.output.match(
        /CREATE TABLE statements must be declared in DurableMigrations\./g
      ) ?? []
    ).toHaveLength(1);
  });

  it.each([
    `
      const table = 'jobs';
      const sql = \`CREATE TABLE \${table} (id TEXT PRIMARY KEY);\`;
    `,
    `
      const statement = 'CREATE ' + operation;
      execute(statement);
    `,
  ])('ignores SQL expressions that cannot be statically resolved', (source) => {
    const result = lint(source, 'durability-migrations-only');

    expect(result).toEqual({ status: 0, output: '' });
  });

  it.each([
    `
      import { DOQB } from 'workers-qb';
      const qb = new DOQB(storage.sql);
      qb.migrations({ migrations });
    `,
    `
      import { DOQB as QueryBuilder } from 'workers-qb';
      new QueryBuilder(storage.sql).migrations({
        migrations,
        tableName: 'migrations',
      });
    `,
    `
      import { DOQB as QueryBuilder } from 'workers-qb';
      let builder;
      builder = new QueryBuilder(storage.sql);
      builder.migrations({ migrations });
    `,
    `
      import { DOQB } from 'workers-qb';
      class Example {
        qb = new DOQB(storage.sql);
        migrate() {
          this.qb.migrations({ migrations });
        }
      }
    `,
    `
      import { DOQB as QueryBuilder } from 'workers-qb';
      class Example {
        #qb = new QueryBuilder(storage.sql);
        migrate() {
          this.#qb.migrations({ migrations, tableName: 'other' });
        }
      }
    `,
    `
      import { DOQB } from 'workers-qb';
      class Example {
        private qb: DOQB;
        constructor() {
          this.qb = new DOQB(storage.sql);
        }
        migrate() {
          this.qb.migrations({ migrations });
        }
      }
    `,
  ])('rejects a non-durability workers-qb migration table', (source) => {
    const result = lint(source, 'durability-migrations-only');

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'workers-qb migrations must use the durability_migrations table.'
    );
  });

  it.each([
    `
      const qb = createApplicationQueryBuilder();
      qb.migrations({ migrations });
    `,
    `
      import { DOQB } from 'another-package';
      const qb = new DOQB(storage.sql);
      qb.migrations({ migrations });
    `,
    `
      import { DOQB } from 'workers-qb';
      function migrate(DOQB: new (...args: unknown[]) => unknown) {
        const qb = new DOQB(storage.sql);
        qb.migrations({ migrations });
      }
    `,
    `
      import { DOQB } from 'workers-qb';
      const qb = new DOQB(storage.sql);
      function migrate(qb: { migrations: (value: unknown) => void }) {
        qb.migrations({ migrations });
      }
    `,
    `
      import { DOQB } from 'workers-qb';
      let qb = new DOQB(storage.sql);
      qb = createApplicationQueryBuilder();
      qb.migrations({ migrations });
    `,
    `
      import { DOQB } from 'workers-qb';
      class Example {
        qb = createApplicationQueryBuilder();
        migrate() {
          this.qb.migrations({ migrations });
        }
      }
    `,
  ])('ignores unrelated migration builders', (source) => {
    const result = lint(source, 'durability-migrations-only');

    expect(result).toEqual({ status: 0, output: '' });
  });
});

describe('abort-after-sync', () => {
  it.each([
    `
      class Example {
        async reset() {
          await this.ctx.storage.put('key', 'value');
          await this.ctx.storage.sync();
          this.ctx.abort('reset');
        }
      }
    `,
    `
      async function reset(state: DurableObjectState) {
        state.storage.sql.exec('DELETE FROM jobs');
        await state.storage.sync();
        state.abort();
      }
    `,
    `
      class Example {
        async alarm() {
          switch (await this.ctx.storage.get('mode')) {
            case 'reset':
              await this.ctx.storage.sync();
              this.ctx.abort('reset');
          }
        }
      }
    `,
    `
      const controller = new AbortController();
      controller.abort();
    `,
  ])('accepts an abort directly after awaiting storage sync', (source) => {
    const result = lint(source, 'abort-after-sync');

    expect(result).toEqual({ status: 0, output: '' });
  });

  it.each([
    `
      class Example {
        reset() {
          this.ctx.storage.put('key', 'value');
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.put('key', 'value');
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset() {
          void this.ctx.storage.sync();
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          this.ctx.storage.put('key', 'value');
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset(other: DurableObjectState) {
          await other.storage.sync();
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          queueMicrotask(() => this.ctx.abort('reset'));
        }
      }
    `,
  ])('rejects an abort that can discard pending writes', (source) => {
    const result = lint(source, 'abort-after-sync');

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'ctx.abort() discards storage writes that have not been flushed'
    );
  });

  it.each([
    `
      class Example {
        async reset() {
          await this.flush();
          this.ctx.abort('reset');
        }

        async flush() {
          await this.ctx.storage.put('state', 'reset');
          await this.ctx.storage.sync();
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.flush();
          this.ctx.abort('reset');
        }

        flush = async () => {
          await this.ctx.storage.put('state', 'reset');
          await this.syncStorage();
        };

        async syncStorage() {
          await this.ctx.storage.sync();
        }
      }
    `,
  ])('accepts an abort after a function that ends by syncing', (source) => {
    const result = lint(source, 'abort-after-sync');

    expect(result).toEqual({ status: 0, output: '' });
  });

  it.each([
    `
      class Example {
        private async reset(reason: string): Promise<void> {
          await this.ctx.storage.sync();
          this.semaphore.dispose();
          const error = new Error(\`aborting: \${reason}\`);
          this.runController.abort(error);
          this.logger.debug(reason);
          this.ctx.abort(error.message);
        }
      }
    `,
    `
      class Example {
        readonly #ctx: DurableObjectState;
        readonly #logger = console;

        async reset() {
          await this.#ctx.storage.sync();
          this.#logger.info('reset');
          this.#ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        readonly #state: DurableObjectState;

        async reset() {
          await this.flush();
          this.closed = true;
          this.#state.abort('reset');
        }

        async flush() {
          await this.#state.storage.put('state', 'reset');
          await this.#state.storage.sync();
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          for (const timer of this.timers) {
            clearTimeout(timer);
          }
          this.timers.forEach((timer) => clearInterval(timer));
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          this.clearTimers();
          this.onReset();
          stopAll(this.sessions);
          this.ctx.abort('reset');
        }

        clearTimers() {
          this.timers.forEach((timer) => clearTimeout(timer));
        }

        onReset = () => {
          this.logger.info('reset');
        };
      }

      function stopAll(sessions: Set<WebSocket>) {
        for (const session of sessions) {
          session.close();
        }
      }
    `,
    `
      import { reportReset } from './metrics';

      async function reset(state: DurableObjectState, reason: string) {
        await state.storage.sync();
        reportReset(reason);
        state.abort(reason);
      }
    `,
  ])(
    'accepts synchronous code that does not write between sync and abort',
    (source) => {
      const result = lint(source, 'abort-after-sync');

      expect(result).toEqual({ status: 0, output: '' });
    }
  );

  it.each([
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          await this.logger.flush();
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async *reset() {
          await this.ctx.storage.sync();
          yield 'reset';
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          for await (const event of this.events) {
            this.logger.info(event);
          }
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          this.items.forEach(async (item) => this.logger.info(item));
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          void this.notify();
          this.ctx.abort('reset');
        }

        async notify() {
          this.logger.info('reset');
        }
      }
    `,
  ])(
    'rejects code between sync and abort that lets other code run',
    (source) => {
      const result = lint(source, 'abort-after-sync');

      expect(result.status).toBe(1);
      expect(result.output).toContain(
        'ctx.abort() discards storage writes that have not been flushed'
      );
    }
  );

  it.each([
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          this.ctx.storage.kv.put('state', 'reset');
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          this.ctx.storage.sql.exec('DELETE FROM jobs');
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          this.ctx.storage.setAlarm(Date.now());
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        readonly #ctx: DurableObjectState;

        async reset() {
          await this.#ctx.storage.sync();
          this.#ctx.storage.delete('state');
          this.#ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          this.markReset();
          this.ctx.abort('reset');
        }

        markReset() {
          this.record('reset');
        }

        record(state: string) {
          this.ctx.storage.kv.put('state', state);
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          this.markReset();
          this.ctx.abort('reset');
        }

        markReset = () => {
          this.ctx.storage.transactionSync(() => {
            this.ctx.storage.sql.exec('DELETE FROM jobs');
          });
        };
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          this.ctx.abort(this.describe());
        }

        describe() {
          this.ctx.storage.kv.put('state', 'reset');
          return 'reset';
        }
      }
    `,
  ])('rejects a storage write between sync and abort', (source) => {
    const result = lint(source, 'abort-after-sync');

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'ctx.abort() discards storage writes that have not been flushed'
    );
  });

  it.each([
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          this.registry.release(this.ctx);
          this.ctx.abort('reset');
        }
      }
    `,
    `
      import { clearJobs } from './jobs';

      class Example {
        async reset() {
          await this.ctx.storage.sync();
          clearJobs(this.ctx.storage.sql);
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          new Cleanup({ storage: this.ctx.storage }).run();
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          this.registry.release(this);
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          const storage = this.ctx.storage;
          storage.put('state', 'reset');
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          void this.ctx.storage.get('state');
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          this.ctx.blockConcurrencyWhile(() => this.load());
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example extends Base {
        async reset() {
          await this.ctx.storage.sync();
          this.cleanup();
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example extends Base {
        async reset() {
          await this.ctx.storage.sync();
          super.reset();
          this.ctx.abort('reset');
        }
      }
    `,
  ])(
    'rejects a call between sync and abort that can reach the state',
    (source) => {
      const result = lint(source, 'abort-after-sync');

      expect(result.status).toBe(1);
      expect(result.output).toContain(
        'ctx.abort() discards storage writes that have not been flushed'
      );
    }
  );

  it.each([
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          if (this.broken) {
            this.ctx.abort('reset');
          }
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          if (this.closed) {
            this.ctx.storage.kv.put('state', 'closed');
          } else if (this.broken) this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          if (this.closed) for await (const event of this.events) {}
          else this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset(mode: string) {
          await this.ctx.storage.sync();
          switch (mode) {
            case 'quiet':
              break;
            case 'reset':
              this.logger.info(mode);
              this.ctx.abort(mode);
          }
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          if (this.closed) {
            return;
          }
          reset: {
            if (!this.broken) {
              break reset;
            }
            this.logger.info('broken');
          }
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          try {
            this.semaphore.dispose();
          } catch (error) {
            this.logger.error(error);
            this.ctx.abort('reset');
          }
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          try {
            this.semaphore.dispose();
          } finally {
            this.ctx.abort('reset');
          }
        }
      }
    `,
  ])(
    'accepts an abort in a branch, case, label or try after the sync',
    (source) => {
      const result = lint(source, 'abort-after-sync');

      expect(result).toEqual({ status: 0, output: '' });
    }
  );

  it.each([
    `
      class Example {
        async reset() {
          if (this.dirty) {
            await this.ctx.storage.sync();
          }
          this.ctx.abort('reset');
        }
      }
    `,
    `
      class Example {
        async reset(mode: string) {
          switch (mode) {
            case 'flush':
              await this.ctx.storage.sync();
            case 'reset':
              this.ctx.abort(mode);
          }
        }
      }
    `,
    `
      class Example {
        async reset(mode: string) {
          await this.ctx.storage.sync();
          switch (mode) {
            case 'mark':
              this.ctx.storage.kv.put('mode', mode);
            case 'reset':
              this.ctx.abort(mode);
          }
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          if (await this.isBroken()) {
            this.ctx.abort('reset');
          }
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          for (const job of this.jobs) {
            this.ctx.abort(job);
          }
        }
      }
    `,
    `
      class Example {
        async reset() {
          try {
            await this.ctx.storage.sync();
          } catch {
            this.ctx.abort('reset');
          }
        }
      }
    `,
    `
      class Example {
        async reset() {
          await this.ctx.storage.sync();
          function abort(ctx: DurableObjectState) {
            ctx.abort('reset');
          }
          abort(this.ctx);
        }
      }
    `,
  ])('rejects an abort the sync does not precede on every path', (source) => {
    const result = lint(source, 'abort-after-sync');

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'ctx.abort() discards storage writes that have not been flushed'
    );
  });

  it('rejects an abort after a function that does not end by syncing', () => {
    const result = lint(
      `
        class Example {
          async reset() {
            await this.flush();
            this.ctx.abort('reset');
          }

          async flush() {
            await this.ctx.storage.sync();
            await this.ctx.storage.put('state', 'reset');
          }
        }
      `,
      'abort-after-sync'
    );

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'ctx.abort() discards storage writes that have not been flushed'
    );
  });
});

describe('transaction-sync-callback', () => {
  it('accepts a synchronous callback', () => {
    const result = lint(
      `
        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec('DELETE FROM jobs');
        });
      `,
      'transaction-sync-callback'
    );

    expect(result).toEqual({ status: 0, output: '' });
  });

  it.each([
    `
      this.ctx.storage.transactionSync(async () => {
        this.ctx.storage.sql.exec('DELETE FROM jobs');
        await flush();
      });
    `,
    `
      storage.transactionSync(async function () {
        storage.sql.exec('DELETE FROM jobs');
      });
    `,
  ])('rejects an async callback', (source) => {
    const result = lint(source, 'transaction-sync-callback');

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'transactionSync() commits when its callback returns'
    );
  });

  it.each([
    `
      class Example {
        reset() {
          this.ctx.storage.transactionSync(() => this.clear());
          this.ctx.storage.transactionSync(() => {
            void this.notify();
          });
        }

        clear() {
          this.ctx.storage.sql.exec('DELETE FROM jobs');
        }

        async notify() {
          await this.env.JOBS.reset();
        }
      }
    `,
    `
      class Example {
        reset() {
          this.ctx.storage.transactionSync(() => {
            void this.save();
          });
        }

        async save() {
          this.ctx.storage.sql.exec('DELETE FROM jobs');
          await this.env.JOBS.reset();
        }
      }
    `,
  ])('accepts calls that write inside the transaction', (source) => {
    const result = lint(source, 'transaction-sync-callback');

    expect(result).toEqual({ status: 0, output: '' });
  });

  it('rejects an async method passed as the callback', () => {
    const result = lint(
      `
        class Example {
          reset() {
            this.ctx.storage.transactionSync(this.clear);
          }

          async clear() {
            this.ctx.storage.sql.exec('DELETE FROM jobs');
          }
        }
      `,
      'transaction-sync-callback'
    );

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'transactionSync() commits when its callback returns'
    );
  });

  it.each([
    `
      class Example {
        reset() {
          this.ctx.storage.transactionSync(() => {
            void this.save();
          });
        }

        async save() {
          const jobs = await this.env.JOBS.list();
          this.ctx.storage.sql.exec('DELETE FROM jobs WHERE id = ?', jobs[0]);
        }
      }
    `,
    `
      async function save(storage: DurableObjectStorage) {
        await flush();
        storage.sql.exec('DELETE FROM jobs');
      }

      class Example {
        reset() {
          this.ctx.storage.transactionSync(() => {
            this.prepare();
          });
        }

        prepare() {
          void save(this.ctx.storage);
        }
      }
    `,
  ])('rejects calls that write after an await', (source) => {
    const result = lint(source, 'transaction-sync-callback');

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      '() leads to an async function that writes to storage after an await'
    );
  });
});

describe('no-deferred-storage-writes', () => {
  it.each([
    `
      class Example {
        submit(job: Job) {
          void this.ctx.storage.put('job', job);
          return 'accepted';
        }
      }
    `,
    `
      class Example {
        submit(job: Job) {
          this.ctx.waitUntil(this.ctx.storage.put('job', job));
          this.ctx.waitUntil(
            (async () => {
              await this.ctx.storage.put('job', job);
            })()
          );
        }
      }
    `,
    `
      class Example {
        async submit(job: Job) {
          await (async () => {
            const result = await render(job);
            await this.ctx.storage.put('result', result);
          })();
          await render(job).then((result) => this.ctx.storage.put('result', result));
        }
      }
    `,
    `
      class Example {
        submit(job: Job) {
          setTimeout(() => this.ctx.storage.sql.exec('SELECT * FROM jobs'), 10);
          setTimeout(() => cache.put('job', job), 10);
        }
      }
    `,
  ])('accepts writes issued before the response', (source) => {
    const result = lint(source, 'no-deferred-storage-writes');

    expect(result).toEqual({ status: 0, output: '' });
  });

  it.each([
    `
      class Example {
        submit(job: Job) {
          this.ctx.waitUntil(
            (async () => {
              const result = await this.env.RENDERER.render(job);
              await this.ctx.storage.put('result', result);
            })()
          );
          return 'accepted';
        }
      }
    `,
    `
      class Example {
        submit(job: Job) {
          void (async () => {
            await render(job);
            this.ctx.storage.sql.exec("UPDATE jobs SET state = 'done'");
          })();
        }
      }
    `,
    `
      class Example {
        submit(job: Job) {
          (async () => {
            for (const item of await render(job)) {
              this.ctx.storage.kv.put(item.id, item);
            }
          })();
        }
      }
    `,
    `
      class Example {
        submit(job: Job) {
          setTimeout(() => void this.ctx.storage.put('job', job), 1_000);
        }
      }
    `,
    `
      function submit(storage: DurableObjectStorage, job: Job) {
        setInterval(async () => {
          await storage.setAlarm(Date.now());
        }, 1_000);
      }
    `,
    `
      class Example {
        submit(job: Job) {
          this.ctx.waitUntil(
            render(job).then((result) => this.ctx.storage.put('result', result))
          );
          void render(job)
            .catch(() => undefined)
            .finally(() => this.ctx.storage.delete('pending'));
        }
      }
    `,
  ])('rejects writes that start after the request can respond', (source) => {
    const result = lint(source, 'no-deferred-storage-writes');

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'This storage write starts after the request can respond'
    );
  });

  it.each([
    `
      class Example {
        submit(job: Job) {
          void this.save(job);
        }

        async save(job: Job) {
          await this.ctx.storage.put('job', job);
          await render(job);
        }
      }
    `,
    `
      class Example {
        async submit(job: Job) {
          await this.renderAndSave(job);
          return this.renderAndSave(job);
        }

        async renderAndSave(job: Job) {
          const result = await render(job);
          await this.ctx.storage.put('result', result);
        }
      }
    `,
  ])('accepts calls that write before the response', (source) => {
    const result = lint(source, 'no-deferred-storage-writes');

    expect(result).toEqual({ status: 0, output: '' });
  });

  it.each([
    `
      class Example {
        submit(job: Job) {
          setTimeout(() => this.save(job), 10);
        }

        save(job: Job) {
          void this.ctx.storage.put('job', job);
        }
      }
    `,
    `
      class Example {
        submit(job: Job) {
          this.ctx.waitUntil(this.renderAndSave(job));
        }

        async renderAndSave(job: Job) {
          const result = await render(job);
          this.save(result);
        }

        save(result: Result) {
          void this.ctx.storage.put('result', result);
        }
      }
    `,
    `
      async function renderAndSave(storage: DurableObjectStorage, job: Job) {
        const result = await render(job);
        await storage.put('result', result);
      }

      class Example {
        submit(job: Job) {
          void renderAndSave(this.ctx.storage, job);
        }
      }
    `,
  ])('rejects calls that write after the response', (source) => {
    const result = lint(source, 'no-deferred-storage-writes');

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      '() makes a storage write that starts after the request can respond'
    );
  });
});

describe('no-alarm-changes-in-alarm-handler', () => {
  it.each([
    `
      class Example {
        async alarm() {
          await this.durability.alarms.set('next', Date.now() + 1_000);
        }

        async start() {
          await this.ctx.storage.setAlarm(Date.now() + 1_000);
        }
      }
    `,
    `
      class Example {
        static alarm(storage: DurableObjectStorage) {
          return storage.setAlarm(Date.now());
        }
      }
    `,
  ])('accepts alarm changes outside the alarm handler', (source) => {
    const result = lint(source, 'no-alarm-changes-in-alarm-handler');

    expect(result).toEqual({ status: 0, output: '' });
  });

  it.each([
    `
      class Example {
        async alarm() {
          await this.ctx.storage.setAlarm(Date.now() + 60_000);
        }
      }
    `,
    `
      class Example {
        async alarm() {
          await this.ctx.storage.transaction(async (txn) => {
            await txn.deleteAlarm();
          });
        }
      }
    `,
    `
      class Example {
        alarm = async () => {
          const { storage } = this.ctx;
          await storage.setAlarm(Date.now() + 60_000);
        };
      }
    `,
  ])('rejects alarm changes inside the alarm handler', (source) => {
    const result = lint(source, 'no-alarm-changes-in-alarm-handler');

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'Calling setAlarm() or deleteAlarm() inside alarm() replaces the retry'
    );
  });

  it('accepts alarm handlers that call functions without alarm changes', () => {
    const result = lint(
      `
        class Example {
          async alarm() {
            await this.process();
          }

          async process() {
            await this.ctx.storage.put('processed', true);
          }

          async start() {
            await this.ctx.storage.setAlarm(Date.now() + 1_000);
          }
        }
      `,
      'no-alarm-changes-in-alarm-handler'
    );

    expect(result).toEqual({ status: 0, output: '' });
  });

  it.each([
    `
      class Example {
        async alarm() {
          await this.process();
        }

        async process() {
          await this.reschedule();
        }

        reschedule() {
          return this.ctx.storage.setAlarm(Date.now() + 60_000);
        }
      }
    `,
    `
      function clear(storage: DurableObjectStorage) {
        return storage.deleteAlarm();
      }

      class Example {
        alarm = async () => {
          await clear(this.ctx.storage);
        };
      }
    `,
  ])('rejects alarm changes through called functions', (source) => {
    const result = lint(source, 'no-alarm-changes-in-alarm-handler');

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      '() calls setAlarm() or deleteAlarm(), which inside alarm() replaces the retry'
    );
  });
});

describe('no-alarm-changes-in-constructor', () => {
  it.each([
    `
      import { DurabilityAlarms } from 'durability';

      class Example {
        alarms = new DurabilityAlarms({
          context: this.ctx,
          handlers: { renew: async () => this.alarms.renew(Date.now() + 1_000) },
        });

        constructor(ctx: DurableObjectState) {
          this.alarms.lifecycle(() => this.ctx.storage.setAlarm(Date.now()));
          ctx.waitUntil(this.alarms.renew.getResult('renew'));
          this.start = () => ctx.storage.setAlarm(Date.now());
        }

        async start() {
          await this.ctx.storage.setAlarm(Date.now() + 1_000);
          await this.alarms.renew(Date.now() + 1_000);
        }
      }
    `,
    `
      import { DurabilitySchedule } from 'durability/experimental';

      class Example {
        schedule = new DurabilitySchedule({ context: this.ctx });
        static alarm = (storage: DurableObjectStorage) => storage.setAlarm(0);

        constructor() {
          this.schedule.get();
        }
      }
    `,
  ])('accepts alarm changes outside construction', (source) => {
    const result = lint(source, 'no-alarm-changes-in-constructor');

    expect(result).toEqual({ status: 0, output: '' });
  });

  it.each([
    `
      class Example {
        constructor(ctx: DurableObjectState) {
          void ctx.storage.setAlarm(Date.now() + 60_000);
        }
      }
    `,
    `
      class Example {
        constructor(ctx: DurableObjectState) {
          ctx.blockConcurrencyWhile(async () => {
            if ((await ctx.storage.getAlarm()) === null) {
              await ctx.storage.setAlarm(Date.now() + 60_000);
            }
          });
        }
      }
    `,
    `
      class Example {
        constructor(ctx: DurableObjectState) {
          void ctx.storage.getAlarm().then(() => ctx.storage.deleteAlarm());
        }
      }
    `,
    `
      class Example {
        pending = this.ctx.storage.setAlarm(Date.now());
      }
    `,
  ])('rejects physical alarm changes during construction', (source) => {
    const result = lint(source, 'no-alarm-changes-in-constructor');

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'so setAlarm() or deleteAlarm() here replaces or removes the pending alarm'
    );
  });

  it.each([
    `
      import { DurabilityAlarms } from 'durability';

      class Example {
        alarms = new DurabilityAlarms({ context: this.ctx, handlers });

        constructor() {
          void this.alarms.renew(Date.now() + 60_000);
        }
      }
    `,
    `
      import { DurabilityAlarms as Alarms } from 'durability';

      class Example {
        constructor(ctx: DurableObjectState) {
          this.alarms = new Alarms({ context: ctx, handlers });
          void this.alarms.renew.cancel();
        }
      }
    `,
    `
      import * as durability from 'durability';

      class Example {
        constructor(ctx: DurableObjectState) {
          const jobs = new durability.Durability({ context: ctx, handlers });
          void (async () => {
            await jobs.resizeImage({ id: 'resize', payload: {} });
          })();
        }
      }
    `,
    `
      import { DurabilitySchedule } from 'durability/experimental';

      class Example {
        schedule = new DurabilitySchedule({ context: this.ctx });
        started = this.schedule.set({ expression: '* * * * *', version: 1 });
      }
    `,
  ])('rejects durability scheduling during construction', (source) => {
    const result = lint(source, 'no-alarm-changes-in-constructor');

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'so this durability call schedules its work again on every load'
    );
  });

  it.each([
    `
      import { DurabilityAlarms } from 'durability';

      class Example {
        alarms = new DurabilityAlarms({ context: this.ctx, handlers });

        constructor() {
          this.listen();
          this.first();
        }

        listen() {
          this.alarms.lifecycle(() => this.subscribe(Date.now()));
          setTimeout(() => this.ctx.storage.setAlarm(Date.now()), 10);
        }

        first() {
          this.second();
        }

        second() {
          this.first();
        }

        subscribe(at: number) {
          return this.alarms.renew(at);
        }
      }
    `,
  ])('accepts calls to functions that change the alarm later', (source) => {
    const result = lint(source, 'no-alarm-changes-in-constructor');

    expect(result).toEqual({ status: 0, output: '' });
  });

  it.each([
    `
      import { DurabilityAlarms } from 'durability';

      class Example {
        alarms = new DurabilityAlarms({ context: this.ctx, handlers });

        constructor() {
          void this.subscribe(Date.now());
        }

        subscribe(at: number) {
          return this.alarms.renew(at);
        }
      }
    `,
    `
      class Example {
        constructor(ctx: DurableObjectState) {
          ctx.blockConcurrencyWhile(() => this.subscribe());
        }

        async subscribe() {
          await this.ensureAlarm();
        }

        ensureAlarm = async () => {
          if ((await this.ctx.storage.getAlarm()) === null) {
            await this.ctx.storage.setAlarm(Date.now() + 60_000);
          }
        };
      }
    `,
    `
      function subscribe(storage: DurableObjectStorage) {
        return storage.setAlarm(Date.now() + 60_000);
      }

      class Example {
        pending = subscribe(this.ctx.storage);
      }
    `,
  ])('rejects calls to functions that change the alarm', (source) => {
    const result = lint(source, 'no-alarm-changes-in-constructor');

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      "subscribe() changes the object's alarm or schedules durability work"
    );
  });
});

describe('no-delete-all-in-transaction', () => {
  it('accepts deleteAll() outside a transaction', () => {
    const result = lint(
      `
        class Example {
          async reset() {
            await this.ctx.storage.deleteAll();
            await this.ctx.storage.transaction(async (txn) => {
              await txn.put('state', 'empty');
            });
          }
        }
      `,
      'no-delete-all-in-transaction'
    );

    expect(result).toEqual({ status: 0, output: '' });
  });

  it.each([
    `
      class Example {
        async reset() {
          await this.ctx.storage.transaction(async (txn) => {
            await txn.deleteAll();
            await txn.put('state', 'empty');
          });
        }
      }
    `,
    `
      class Example {
        reset() {
          this.ctx.storage.transactionSync(() => {
            void this.ctx.storage.deleteAll();
            this.ctx.storage.sql.exec('CREATE TABLE jobs (id TEXT)');
          });
        }
      }
    `,
    `
      class Example {
        async reset(keys: string[]) {
          await this.ctx.storage.transaction(async () => {
            await Promise.all(keys.map(() => this.ctx.storage.deleteAll()));
          });
        }
      }
    `,
  ])('rejects deleteAll() inside a transaction', (source) => {
    const result = lint(source, 'no-delete-all-in-transaction');

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'deleteAll() cannot run inside a transaction'
    );
  });

  it('accepts a function that calls deleteAll() outside a transaction', () => {
    const result = lint(
      `
        class Example {
          async reset() {
            await this.clear();
            await this.ctx.storage.transaction(async (txn) => {
              await txn.put('state', 'empty');
            });
          }

          clear() {
            return this.ctx.storage.deleteAll();
          }
        }
      `,
      'no-delete-all-in-transaction'
    );

    expect(result).toEqual({ status: 0, output: '' });
  });

  it('rejects deleteAll() through a function called in a transaction', () => {
    const result = lint(
      `
        class Example {
          async reset() {
            await this.ctx.storage.transaction(async () => {
              await this.clear();
            });
          }

          async clear() {
            await this.removeEverything();
          }

          removeEverything() {
            return this.ctx.storage.deleteAll();
          }
        }
      `,
      'no-delete-all-in-transaction'
    );

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'clear() calls deleteAll(), which cannot run inside a transaction'
    );
  });
});

describe('no-wait-until-in-durable-object', () => {
  const reports = (output: string) =>
    output.match(/waitUntil\(\) does not make work durable/g) ?? [];

  it.each([
    [
      'a DurableObject subclass',
      `
        import { DurableObject } from 'cloudflare:workers';

        class Jobs extends DurableObject<Env> {
          fetch() {
            this.ctx.waitUntil(this.env.QUEUE.send('job'));
            return new Response('ok');
          }
        }
      `,
    ],
    [
      'a renamed DurableObject import',
      `
        import { DurableObject as Base } from 'cloudflare:workers';

        class Jobs extends Base<Env> {
          fetch() {
            this.ctx.waitUntil(this.env.QUEUE.send('job'));
            return new Response('ok');
          }
        }
      `,
    ],
    [
      'a namespace import',
      `
        import * as workers from 'cloudflare:workers';

        class Jobs extends workers.DurableObject<Env> {
          fetch() {
            this.ctx.waitUntil(this.env.QUEUE.send('job'));
            return new Response('ok');
          }
        }
      `,
    ],
    [
      'a private state field',
      `
        import { DurableObject } from 'cloudflare:workers';

        class Jobs extends DurableObject<Env> {
          #state: DurableObjectState;

          constructor(state: DurableObjectState, env: Env) {
            super(state, env);
            this.#state = state;
          }

          fetch() {
            this.#state.waitUntil(this.env.QUEUE.send('job'));
            return new Response('ok');
          }
        }
      `,
    ],
    [
      'the state passed to the constructor',
      `
        import { DurableObject } from 'cloudflare:workers';

        class Jobs extends DurableObject<Env> {
          constructor(ctx: DurableObjectState, env: Env) {
            super(ctx, env);
            ctx.waitUntil(env.QUEUE.send('loaded'));
          }
        }
      `,
    ],
    [
      'a callback in a method',
      `
        import { DurableObject } from 'cloudflare:workers';

        class Jobs extends DurableObject<Env> {
          fetch() {
            setTimeout(() => this.ctx.waitUntil(this.env.QUEUE.send('job')), 10);
            return new Response('ok');
          }
        }
      `,
    ],
    [
      'a class holding a durability helper',
      `
        class Jobs {
          durability = createDurability();

          fetch() {
            this.ctx.waitUntil(this.env.QUEUE.send('job'));
            return new Response('ok');
          }
        }
      `,
    ],
  ])('rejects waitUntil() in %s', (_name, source) => {
    const result = lint(source, 'no-wait-until-in-durable-object');

    expect(result.status).toBe(1);
    expect(reports(result.output)).toHaveLength(1);
  });

  it('reports waitUntil() in a method once, where it is written', () => {
    const result = lint(
      `
        import { DurableObject } from 'cloudflare:workers';

        class Jobs extends DurableObject<Env> {
          fetch() {
            this.notify();
            return new Response('ok');
          }

          notify() {
            this.ctx.waitUntil(this.env.QUEUE.send('job'));
          }
        }
      `,
      'no-wait-until-in-durable-object'
    );

    expect(result.status).toBe(1);
    expect(reports(result.output)).toHaveLength(1);
    expect(result.output).not.toContain('notify() calls waitUntil()');
  });

  it('rejects waitUntil() through a function declared outside the class', () => {
    const result = lint(
      `
        import { DurableObject } from 'cloudflare:workers';

        const sendLater = (ctx: DurableObjectState, queue: Queue) =>
          ctx.waitUntil(queue.send('job'));

        class Jobs extends DurableObject<Env> {
          fetch() {
            sendLater(this.ctx, this.env.QUEUE);
            return new Response('ok');
          }
        }
      `,
      'no-wait-until-in-durable-object'
    );

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'sendLater() calls waitUntil() on the Durable Object state, which does not make work durable'
    );
  });

  it.each([
    [
      'a WorkerEntrypoint',
      `
        import { WorkerEntrypoint } from 'cloudflare:workers';

        class Api extends WorkerEntrypoint<Env> {
          fetch() {
            this.ctx.waitUntil(this.env.QUEUE.send('job'));
            return new Response('ok');
          }
        }
      `,
    ],
    [
      'a module Worker handler',
      `
        export default {
          fetch(request: Request, env: Env, ctx: ExecutionContext) {
            ctx.waitUntil(env.QUEUE.send('job'));
            return new Response('ok');
          },
          scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
            ctx.waitUntil(env.QUEUE.send('tick'));
          },
        };
      `,
    ],
    [
      'a helper called from a module Worker handler',
      `
        const sendLater = (ctx: ExecutionContext, queue: Queue) =>
          ctx.waitUntil(queue.send('job'));

        export default {
          fetch(request: Request, env: Env, ctx: ExecutionContext) {
            sendLater(ctx, env.QUEUE);
            return new Response('ok');
          },
        };
      `,
    ],
    [
      'another object in a Durable Object',
      `
        import { DurableObject } from 'cloudflare:workers';

        class Jobs extends DurableObject<Env> {
          fetch() {
            this.tracker.waitUntil(this.env.QUEUE.send('job'));
            return new Response('ok');
          }
        }
      `,
    ],
    [
      'a class extending a DurableObject not from cloudflare:workers',
      `
        class DurableObject {}

        class Jobs extends DurableObject {
          fetch() {
            this.ctx.waitUntil(this.env.QUEUE.send('job'));
            return new Response('ok');
          }
        }
      `,
    ],
  ])('accepts waitUntil() in %s', (_name, source) => {
    const result = lint(source, 'no-wait-until-in-durable-object');

    expect(result).toEqual({ status: 0, output: '' });
  });
});
