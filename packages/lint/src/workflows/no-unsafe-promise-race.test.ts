import { describe, expect, it } from 'vitest';

import {
  cleanOutcome,
  reportedOutcome,
  lintSingle,
  workflowRun,
} from '../test-helpers.ts';

const ruleName = 'no-unsafe-promise-race';

describe('no-unsafe-promise-race', () => {
  it.each([
    workflowRun(`
      await Promise.all([
        step.do('a', async () => 1),
        step.do('b', async () => 2),
      ]);
      await Promise.allSettled([
        step.do('c', async () => 3),
        step.do('d', async () => 4),
      ]);
      await step.do('race-inside-step', async () => {
        const first = await Promise.race([fetch('https://a.example'), fetch('https://b.example')]);
        const any = await Promise.any([fetch('https://c.example'), fetch('https://d.example')]);
        return { first, any };
      });
    `),
    `
      export default {
        async fetch() {
          const res = await Promise.race([fetch('https://a.example'), fetch('https://b.example')]);
          return res;
        },
      };
    `,
  ])(
    'accepts Promise.all/allSettled outside step.do, Promise.race/any inside step.do, and non-workflow code',
    (source) => {
      expect(lintSingle(source, ruleName)).toEqual(cleanOutcome);
    }
  );

  it.each(['race', 'any'])(
    'rejects Promise.%s() outside step.do()',
    (method) => {
      const source = workflowRun(`
      await Promise.${method}([
        step.do('work', async () => 'ok'),
        step.sleep('timeout', '10 seconds'),
      ]);
    `);

      expect(lintSingle(source, ruleName)).toEqual(
        reportedOutcome(
          `Avoid Promise.${method}() outside a step.do() callback`
        )
      );
    }
  );
});
