import { describe, expect, it } from 'vitest';

import {
  cleanOutcome,
  reportedOutcome,
  lintSingle,
  lintWorkspace,
  workflowRun,
} from '../test-helpers.ts';

const ruleName = 'no-console-outside-step';

describe('no-console-outside-step', () => {
  it.each([
    workflowRun(`
      await step.do('work', async () => {
        console.log('inside step');
        console.warn('warning inside step');
        return 'ok';
      });
    `),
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
      expect(lintSingle(source, ruleName)).toEqual(cleanOutcome);
    }
  );

  it('reports console calls outside step.do() and runs as warning in workflows category', () => {
    const source = workflowRun(`
      console.log('replayed on resume');
      await step.do('work', async () => 'ok');
    `);

    expect(lintSingle(source, ruleName)).toEqual(
      reportedOutcome('Avoid console.log() outside a step.do() callback')
    );

    const warnOutcome = lintWorkspace(
      { 'workflow.ts': source },
      { [`durability/${ruleName}`]: 'warn' },
      ['workflow.ts']
    );

    expect(warnOutcome.status).toBe(0);
    expect(warnOutcome.output).toContain(
      '[Warning/durability(no-console-outside-step)]'
    );
  });
});
