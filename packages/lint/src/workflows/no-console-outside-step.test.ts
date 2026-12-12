import { describe, expect, it } from 'vitest';

import { lintSingle, lintWorkspace } from '../test-helpers.ts';

const ruleName = 'no-console-outside-step';

describe('no-console-outside-step', () => {
  it.each([
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class StepLoggingWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          await step.do('work', async () => {
            console.log('inside step');
            console.warn('warning inside step');
            return 'ok';
          });
        }
      }
    `,
    `
      export default {
        fetch() {
          console.log('outside workflow');
          return new Response('ok');
        },
      };
    `,
  ])(
    'accepts console calls inside step.do() and outside workflow code',
    (source) => {
      const lintOutcome = lintSingle(source, ruleName);

      expect(lintOutcome).toEqual({ status: 0, output: '' });
    }
  );

  it('reports console calls outside step.do() and runs as warning in workflows category', () => {
    const errorOutcome = lintSingle(
      `
        import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

        export class TopLevelLogWorkflow extends WorkflowEntrypoint {
          async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
            console.log('replayed on resume');
            await step.do('work', async () => 'ok');
          }
        }
      `,
      ruleName
    );

    expect(errorOutcome.status).toBe(1);
    expect(errorOutcome.output).toContain(
      'Avoid console.log() outside a step.do() callback'
    );

    const warnOutcome = lintWorkspace(
      {
        'workflow.ts': `
          import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

          export class TopLevelLogWorkflow extends WorkflowEntrypoint {
            async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
              console.info('replayed on resume');
              await step.do('work', async () => 'ok');
            }
          }
        `,
      },
      { [`durability/${ruleName}`]: 'warn' },
      ['workflow.ts']
    );

    expect(warnOutcome.status).toBe(0);
    expect(warnOutcome.output).toContain(
      '[Warning/durability(no-console-outside-step)]'
    );
  });
});
