import { describe, expect, it } from 'vitest';

import { lintSingle } from '../test-helpers.ts';

const ruleName = 'no-nested-steps';

describe('no-nested-steps', () => {
  it.each([
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class GoodWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          const first = await step.do('first', async () => 'one');
          await step.sleep('pause', '5 seconds');
          await step.sleepUntil('until', new Date(event.timestamp));
          await step.waitForEvent('paid', { type: 'paid' });
          await Promise.all([
            step.do('parallel-a', async () => first),
            step.do('parallel-b', async () => 'two'),
          ]);
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class NonStepWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          const helper = { do: (_n: string, fn: () => void) => fn(), sleep: () => {} };
          await step.do('work', async () => {
            helper.do('nested', () => {});
            helper.sleep();
          });
        }
      }
    `,
  ])('accepts top-level steps and non-step calls inside step.do', (source) => {
    const lintOutcome = lintSingle(source, ruleName);

    expect(lintOutcome).toEqual({ status: 0, output: '' });
  });

  it.each([
    [
      'do',
      `
        import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

        export class NestedDoWorkflow extends WorkflowEntrypoint {
          async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
            await step.do('outer', async () => {
              await step.do('inner', async () => 1);
            });
          }
        }
      `,
    ],
    [
      'sleep',
      `
        import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

        export class NestedSleepWorkflow extends WorkflowEntrypoint {
          async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
            await step.do('outer', { retries: { limit: 2, delay: '1s' } }, async () => {
              await step.sleep('inner-sleep', '5 seconds');
            });
          }
        }
      `,
    ],
    [
      'sleepUntil',
      `
        import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

        export class NestedSleepUntilWorkflow extends WorkflowEntrypoint {
          async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
            await step.do('outer', async () => {
              await step.sleepUntil('inner-until', new Date(event.timestamp));
            });
          }
        }
      `,
    ],
    [
      'waitForEvent',
      `
        import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

        export class NestedWaitWorkflow extends WorkflowEntrypoint {
          async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
            await step.do('outer', async () => {
              await step.waitForEvent('inner-event', { type: 'approved' });
            });
          }
        }
      `,
    ],
    [
      'do',
      `
        import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

        export class IndirectNestedWorkflow extends WorkflowEntrypoint {
          async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
            await step.do('outer', async () => {
              await this.runInner(step);
            });
          }

          async runInner(step: WorkflowStep) {
            await step.do('inner', async () => 1);
          }
        }
      `,
    ],
  ])('rejects nested step.%s() calls inside step.do()', (method, source) => {
    const lintOutcome = lintSingle(source, ruleName);

    expect(lintOutcome.status).toBe(1);
    expect(lintOutcome.output).toContain(
      `Do not call step.${method}() inside a step.do() callback`
    );
  });
});
