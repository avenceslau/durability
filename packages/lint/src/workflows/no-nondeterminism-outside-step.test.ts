import { describe, expect, it } from 'vitest';

import {
  cleanOutcome,
  reportedOutcome,
  lintSingle,
  workflowRun,
} from '../test-helpers.ts';

const ruleName = 'no-nondeterminism-outside-step';

describe('no-nondeterminism-outside-step', () => {
  it.each([
    workflowRun(`
      const startedAt = new Date(event.timestamp);
      const scheduled = new Date(event.payload.scheduledAt);
      const epoch = new Date(1700000000000);
      const fixed = new Date(2025, 0, 1);
      const parsed = Date.parse('2025-01-01T00:00:00Z');
      const utc = Date.UTC(2025, 0, 1);

      const generated = await step.do('generate', async () => ({
        now: Date.now(),
        date: new Date(),
        rand: Math.random(),
        id: crypto.randomUUID(),
        perf: performance.now(),
      }));

      return { startedAt, scheduled, epoch, fixed, parsed, utc, generated };
    `),
    `
      export default {
        fetch() {
          return new Response(JSON.stringify({ now: Date.now(), id: crypto.randomUUID() }));
        },
      };
    `,
  ])(
    'accepts deterministic dates, nondeterminism inside step.do(), and non-workflow code',
    (source) => {
      expect(lintSingle(source, ruleName)).toEqual(cleanOutcome);
    }
  );

  it.each([
    ['Date.now()', 'const value = Date.now();', ''],
    ['new Date()', 'const value = new Date().toISOString();', ''],
    ['Math.random()', 'const value = Math.random();', ''],
    ['crypto.randomUUID()', 'const value = crypto.randomUUID();', ''],
    ['performance.now()', 'const value = performance.now();', ''],
    [
      'randomUUID()',
      'const value = randomUUID();',
      "import { randomUUID } from 'node:crypto';",
    ],
  ])('rejects %s outside a step.do() callback', (api, statement, preamble) => {
    const source = workflowRun(
      `
      ${statement}
      await step.do('save', async () => value);
    `,
      { preamble }
    );

    expect(lintSingle(source, ruleName)).toEqual(
      reportedOutcome(
        `Avoid non-deterministic ${api} outside a step.do() callback`
      )
    );
  });
});
