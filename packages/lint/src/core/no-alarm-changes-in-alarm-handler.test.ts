import { describe, expect, it } from 'vitest';

import { lintSingle as lint } from '../test-helpers.ts';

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
