import { describe, expect, it } from 'vitest';

import { lintSingle } from '../test-helpers.ts';

const ruleName = 'await-workflow-steps';

describe('await-workflow-steps', () => {
  it.each([
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class AwaitedStepsWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<string[]>, step: WorkflowStep) {
          await step.do('first', async () => 1);
          await step.sleep('pause', '5 seconds');
          await step.sleepUntil('until', new Date(event.timestamp));
          await step.waitForEvent('paid', { type: 'paid' });

          await Promise.all([
            step.do('a', async () => 1),
            step.do('b', async () => 2),
          ]);

          const laterA = step.do('later-a', async () => 1);
          const laterB = step.do('later-b', async () => 2);
          await laterA;
          await laterB;

          const mapped = event.payload.map((id) =>
            step.do(\`item-\${id}\`, async () => id)
          );
          await Promise.allSettled(mapped);

          // Non-step promises are outside this rule's scope (handled by workflow-await-promises).
          fetch('https://example.com/non-step');
        }
      }
    `,
  ])(
    'accepts awaited steps, Promise.all, later awaits, and ignores non-step promises',
    (source) => {
      const lintOutcome = lintSingle(source, ruleName);

      expect(lintOutcome).toEqual({ status: 0, output: '' });
    }
  );

  it.each([
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class DanglingDoWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          step.do('charge', async () => 'done');
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class DanglingSleepWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          void step.sleep('wait', '10 seconds');
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class DanglingVarWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          const pending = step.waitForEvent('paid', { type: 'paid' });
          return 'started';
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class DanglingCombinatorWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          Promise.all([
            step.do('a', async () => 1),
            step.do('b', async () => 2),
          ]);
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class DanglingMapWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<string[]>, step: WorkflowStep) {
          const tasks = event.payload.map((id) =>
            step.do(\`item-\${id}\`, async () => id)
          );
          return tasks.length;
        }
      }
    `,
  ])('rejects dangling workflow step promises', (source) => {
    const lintOutcome = lintSingle(source, ruleName);

    expect(lintOutcome.status).toBe(1);
    expect(lintOutcome.output).toContain(
      'Workflow step promises must be awaited'
    );
  });
});
