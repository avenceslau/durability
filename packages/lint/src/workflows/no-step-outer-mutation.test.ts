import { describe, expect, it } from 'vitest';

import { lintSingle } from '../test-helpers.ts';

const ruleName = 'no-step-outer-mutation';

describe('no-step-outer-mutation', () => {
  it.each([
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class GoodWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<string[]>, step: WorkflowStep) {
          let total = 0;
          const items: string[] = [];

          const batch = await step.do('compute', async () => {
            let localCount = 0;
            const localItems: string[] = [];
            for (const id of event.payload) {
              localCount += 1;
              localItems.push(id.toUpperCase());
            }
            const copy = [...items];
            copy.push('x');
            return { localCount, localItems, copy };
          });

          total += batch.localCount;
          items.push(...batch.localItems);
          return { total, items };
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class EnvBindingWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<string>, step: WorkflowStep) {
          await step.do('cleanup', async () => {
            await this.env.KV.delete(event.payload);
            await this.env.CACHE.set(event.payload, 'done');
          });
        }
      }
    `,
  ])(
    'accepts callback-local mutations, outer updates outside step.do, and env binding calls',
    (source) => {
      const lintOutcome = lintSingle(source, ruleName);

      expect(lintOutcome).toEqual({ status: 0, output: '' });
    }
  );

  it.each([
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class MutatingWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          let count = 0;
          await step.do('inc', async () => {
            count += 1;
          });
          return count;
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class MutatingArrayWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<string>, step: WorkflowStep) {
          const items: string[] = [];
          await step.do('collect', async () => {
            items.push(event.payload);
          });
          return items;
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class MutatingAliasWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<string>, step: WorkflowStep) {
          const items: string[] = [];
          await step.do('collect', async () => {
            const ref = items;
            ref.push(event.payload);
          });
          return items;
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class MutatingThisWorkflow extends WorkflowEntrypoint {
        count = 0;

        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          await step.do('inc', async () => {
            this.count += 1;
          });
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      const cache = new Map<string, string>();

      export class MutatingModuleWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<string>, step: WorkflowStep) {
          await step.do('cache', async () => {
            cache.set('last', event.payload);
          });
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class ObjectAssignWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          const state: Record<string, boolean> = {};
          await step.do('assign', async () => {
            Object.assign(state, { done: true });
          });
          return state;
        }
      }
    `,
  ])(
    'rejects writes and mutating calls on outer captured state inside step.do()',
    (source) => {
      const lintOutcome = lintSingle(source, ruleName);

      expect(lintOutcome.status).toBe(1);
      expect(lintOutcome.output).toContain('Do not mutate outer state');
    }
  );
});
