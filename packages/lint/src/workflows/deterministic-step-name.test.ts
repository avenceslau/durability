import { describe, expect, it } from 'vitest';

import {
  cleanOutcome,
  reportedOutcome,
  lintSingle,
  workflowRun,
} from '../test-helpers.ts';

const ruleName = 'deterministic-step-name';

describe('deterministic-step-name', () => {
  it('accepts static and stable dynamic step names', () => {
    const source = workflowRun(`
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
    `);

    expect(lintSingle(source, ruleName)).toEqual(cleanOutcome);
  });

  it.each([
    "await step.do(`charge-${Date.now()}`, async () => 'ok');",
    "await step.do('charge-' + Math.random(), async () => 'ok');",
    `
      const id = crypto.randomUUID();
      await step.sleep(\`wait-\${id}\`, '5 seconds');
    `,
    `
      const ts = new Date().toISOString();
      await step.waitForEvent(\`approval-\${ts}\`, { type: 'approved' });
    `,
  ])('rejects non-deterministic step names', (body) => {
    expect(lintSingle(workflowRun(body), ruleName)).toEqual(
      reportedOutcome(
        'Workflow step names must be deterministic across replays'
      )
    );
  });
});
