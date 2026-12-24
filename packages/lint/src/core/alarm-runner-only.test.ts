import { describe, expect, it } from 'vitest';

import { lintSingle as lint } from '../test-helpers.ts';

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
