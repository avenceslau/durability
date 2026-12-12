import { describe, expect, it } from 'vitest';

import { lintSingle } from '../test-helpers.ts';

const ruleName = 'no-unsafe-promise-race';

describe('no-unsafe-promise-race', () => {
  it.each([
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class SafeRaceWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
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
        }
      }
    `,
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
      const lintOutcome = lintSingle(source, ruleName);

      expect(lintOutcome).toEqual({ status: 0, output: '' });
    }
  );

  it.each([
    [
      'race',
      `
        import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

        export class UnsafeRaceWorkflow extends WorkflowEntrypoint {
          async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
            await Promise.race([
              step.do('work', async () => 'ok'),
              step.sleep('timeout', '10 seconds'),
            ]);
          }
        }
      `,
    ],
    [
      'any',
      `
        import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

        export class UnsafeAnyWorkflow extends WorkflowEntrypoint {
          async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
            await Promise.any([
              step.do('primary', async () => 'a'),
              step.do('fallback', async () => 'b'),
            ]);
          }
        }
      `,
    ],
  ])('rejects Promise.%s() outside step.do()', (method, source) => {
    const lintOutcome = lintSingle(source, ruleName);

    expect(lintOutcome.status).toBe(1);
    expect(lintOutcome.output).toContain(
      `Avoid Promise.${method}() outside a step.do() callback`
    );
  });
});
