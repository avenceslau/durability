import { describe, expect, it } from 'vitest';

import { lintSingle as lint } from '../test-helpers.ts';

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
