import { describe, expect, it } from 'vitest';

import { lintSingle as lint } from '../test-helpers.ts';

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
