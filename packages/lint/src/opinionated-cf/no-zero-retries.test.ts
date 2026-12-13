import { describe, expect, it } from 'vitest';

import {
  cleanOutcome,
  reportedOutcome,
  lintSingle,
  workflowRun,
} from '../test-helpers.ts';

const ruleName = 'no-zero-retries';

describe('no-zero-retries', () => {
  it.each([
    workflowRun(`
      await step.do('no-options', async () => 'ok');
      await step.do('timeout-only', { timeout: '1 minute' }, async () => 'ok');
      await step.do(
        'positive-limit',
        { retries: { limit: 3, delay: '5 seconds' } },
        async () => 'ok'
      );
      await step.do(
        'infinite-limit',
        { retries: { limit: Infinity, delay: 0, backoff: 'exponential' } },
        async () => 'ok'
      );
      await step.sleep('pause', '10 seconds');
      await step.sleepUntil('until', new Date());
      await step.waitForEvent('paid', { type: 'paid', timeout: '1 hour' });
    `),
    workflowRun(
      `
      await step.do('charge', defaultStepConfig, async () => 'ok');
      await step.do(
        'notify',
        { ...defaultStepConfig, timeout: '1 minute' },
        async () => 'ok'
      );
    `,
      {
        preamble: `const defaultStepConfig = {
  retries: { limit: 5, delay: '10 seconds', backoff: 'exponential' },
};`,
      }
    ),
    workflowRun(`
      const other = { do: (_name: string, _opts: object, fn: () => void) => fn() };
      other.do('local', { retries: { limit: 0 } }, () => {});
      {
        const step = other;
        step.do('shadowed', { retries: { limit: 0 } }, () => {});
      }
      await step.sleep('wait', '1 second');
    `),
    `
      const runner = { do: (_name: string, _opts: object, fn: () => void) => fn() };
      runner.do('not-a-workflow', { retries: { limit: 0 } }, () => {});
    `,
  ])(
    'accepts step.do without options, without retries, with positive limits, and unrelated .do calls',
    (source) => {
      expect(lintSingle(source, ruleName)).toEqual(cleanOutcome);
    }
  );

  it.each([
    workflowRun(
      "await step.do('charge', { retries: { limit: 0, delay: '1 second' } }, async () => 'ok');"
    ),
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      const disabledConfig = { retries: { limit: 0, delay: '5 seconds' } };

      export class BillingWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, workflowStep: WorkflowStep) {
          await workflowStep.do('charge', disabledConfig, async () => 'ok');
        }
      }
    `,
    workflowRun(
      `
      await step.do(
        'charge',
        { retries: { ...baseRetries, limit: 0 } },
        async () => 'ok'
      );
    `,
      { preamble: "const baseRetries = { limit: 3, delay: '5 seconds' };" }
    ),
    `
      import { type WorkflowStep } from 'cloudflare:workers';

      export function charge(step: WorkflowStep) {
        const s = step;
        return s.do('charge', { retries: { limit: 0, delay: '1s' } }, async () => 'ok');
      }
    `,
  ])('rejects step.do() configured with retries.limit: 0', (source) => {
    expect(lintSingle(source, ruleName)).toEqual(
      reportedOutcome(
        'Workflow step.do() disables retries with retries.limit: 0'
      )
    );
  });
});
