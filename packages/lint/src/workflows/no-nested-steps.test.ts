import { describe, expect, it } from 'vitest';

import {
  cleanOutcome,
  reportedOutcome,
  lintSingle,
  workflowRun,
} from '../test-helpers.ts';

const ruleName = 'no-nested-steps';

describe('no-nested-steps', () => {
  it.each([
    workflowRun(`
      const first = await step.do('first', async () => 'one');
      await step.sleep('pause', '5 seconds');
      await step.sleepUntil('until', new Date(event.timestamp));
      await step.waitForEvent('paid', { type: 'paid' });
      await Promise.all([
        step.do('parallel-a', async () => first),
        step.do('parallel-b', async () => 'two'),
      ]);
    `),
    workflowRun(`
      const helper = { do: (_n: string, fn: () => void) => fn(), sleep: () => {} };
      await step.do('work', async () => {
        helper.do('nested', () => {});
        helper.sleep();
      });
    `),
  ])('accepts top-level steps and non-step calls inside step.do', (source) => {
    expect(lintSingle(source, ruleName)).toEqual(cleanOutcome);
  });

  it.each([
    [
      'do',
      workflowRun(`
        await step.do('outer', async () => {
          await step.do('inner', async () => 1);
        });
      `),
    ],
    [
      'sleep',
      workflowRun(`
        await step.do('outer', { retries: { limit: 2, delay: '1s' } }, async () => {
          await step.sleep('inner-sleep', '5 seconds');
        });
      `),
    ],
    [
      'sleepUntil',
      workflowRun(`
        await step.do('outer', async () => {
          await step.sleepUntil('inner-until', new Date(event.timestamp));
        });
      `),
    ],
    [
      'waitForEvent',
      workflowRun(`
        await step.do('outer', async () => {
          await step.waitForEvent('inner-event', { type: 'approved' });
        });
      `),
    ],
    [
      'do',
      workflowRun(
        `
        await step.do('outer', async () => {
          await this.runInner(step);
        });
      `,
        {
          members: `
  async runInner(step: WorkflowStep) {
    await step.do('inner', async () => 1);
  }`,
        }
      ),
    ],
  ])('rejects nested step.%s() calls inside step.do()', (method, source) => {
    expect(lintSingle(source, ruleName)).toEqual(
      reportedOutcome(
        `Do not call step.${method}() inside a step.do() callback`
      )
    );
  });
});
