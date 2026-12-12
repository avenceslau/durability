import { describe, expect, it } from 'vitest';

import { lintSingle } from '../test-helpers.ts';

const ruleName = 'deterministic-step-name';

describe('deterministic-step-name', () => {
  it.each([
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class StableNamesWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<{ orderId: string; items: string[] }>, step: WorkflowStep) {
          await step.do('load-order', async () => event.payload.orderId);
          await step.do(\`charge-\${event.payload.orderId}\`, async () => 'paid');

          const day = new Date(event.timestamp).toISOString().slice(0, 10);
          await step.do(\`report-\${day}\`, async () => 'ok');

          const generatedId = await step.do('generate-id', async () => crypto.randomUUID());
          await step.do(\`dispatch-\${generatedId}\`, async () => 'sent');

          for (let index = 0; index < event.payload.items.length; index += 1) {
            const item = event.payload.items[index];
            await step.do(\`item-\${index}-\${item}\`, async () => item);
          }
        }
      }
    `,
  ])('accepts static and stable dynamic step names', (source) => {
    const lintOutcome = lintSingle(source, ruleName);

    expect(lintOutcome).toEqual({ status: 0, output: '' });
  });

  it.each([
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class BadNamesWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          await step.do(\`charge-\${Date.now()}\`, async () => 'ok');
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class BadNamesWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          await step.do('charge-' + Math.random(), async () => 'ok');
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class BadNamesWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          const id = crypto.randomUUID();
          await step.sleep(\`wait-\${id}\`, '5 seconds');
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class BadNamesWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          const ts = new Date().toISOString();
          await step.waitForEvent(\`approval-\${ts}\`, { type: 'approved' });
        }
      }
    `,
  ])('rejects non-deterministic step names', (source) => {
    const lintOutcome = lintSingle(source, ruleName);

    expect(lintOutcome.status).toBe(1);
    expect(lintOutcome.output).toContain(
      'Workflow step names must be deterministic across replays'
    );
  });
});
