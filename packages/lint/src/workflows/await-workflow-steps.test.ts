import { describe, expect, it } from 'vitest';

import {
  cleanOutcome,
  reportedOutcome,
  lintSingle,
  workflowRun,
} from '../test-helpers.ts';

const ruleName = 'await-workflow-steps';

describe('await-workflow-steps', () => {
  it('accepts awaited steps, Promise.all, later awaits, and ignores non-step promises', () => {
    const source = workflowRun(`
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
    `);

    expect(lintSingle(source, ruleName)).toEqual(cleanOutcome);
  });

  it.each([
    "step.do('charge', async () => 'done');",
    "void step.sleep('wait', '10 seconds');",
    `
      const pending = step.waitForEvent('paid', { type: 'paid' });
      return 'started';
    `,
    `
      Promise.all([
        step.do('a', async () => 1),
        step.do('b', async () => 2),
      ]);
    `,
    `
      const tasks = event.payload.map((id) =>
        step.do(\`item-\${id}\`, async () => id)
      );
      return tasks.length;
    `,
  ])('rejects dangling workflow step promises', (body) => {
    expect(lintSingle(workflowRun(body), ruleName)).toEqual(
      reportedOutcome('Workflow step promises must be awaited')
    );
  });
});
