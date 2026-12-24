import { describe, expect, it } from 'vitest';

import { lintSingle as lint } from '../test-helpers.ts';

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
