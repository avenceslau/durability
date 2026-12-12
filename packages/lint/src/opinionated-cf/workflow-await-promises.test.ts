import { describe, expect, it } from 'vitest';

import { lintSingle, lintWorkspace } from '../test-helpers.ts';

const ruleName = 'workflow-await-promises';

describe('workflow-await-promises', () => {
  it.each([
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class BillingWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          const customer = await step.do('load', async () => {
            const response = await fetch('https://example.com');
            return response;
          });
          await step.sleep('pause', '5 seconds');
          await step.sleepUntil('deadline', new Date());
          await step.waitForEvent('paid', { type: 'paid' });
          return customer;
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class ParallelWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<string[]>, step: WorkflowStep) {
          await Promise.all([
            step.do('a', async () => 1),
            step.do('b', async () => 2),
          ]);

          const first = step.do('first', async () => 1);
          const second = step.do('second', async () => 2);
          await Promise.allSettled([first, second]);

          const raced = await Promise.race([
            step.do('work', async () => 'ok'),
            step.sleep('timeout', '10 seconds'),
          ]);

          const tasks = event.payload.map((id) =>
            step.do(\`item-\${id}\`, async () => id)
          );
          await Promise.all(tasks);

          const queued: Promise<string>[] = [];
          for (const id of event.payload) {
            queued.push(step.do(\`q-\${id}\`, async () => id));
          }
          for (const task of queued) {
            await task;
          }

          return raced;
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      function formatLabel(value: string) {
        return value.trim().toUpperCase();
      }

      export class SyncCallsWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<string[]>, step: WorkflowStep) {
          console.log('starting');
          const labels = event.payload.map((item) => formatLabel(item));
          const id = this.env.COUNTER.idFromName('main');
          const result = await step.do('compute', async () => {
            console.log(labels, id);
            return labels.join(',');
          });
          return result;
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class ConditionalWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<boolean>, step: WorkflowStep) {
          let task;
          if (event.payload) {
            task = step.do('a', async () => 1);
          } else {
            task = step.do('b', async () => 2);
          }
          return await task;
        }
      }
    `,
    `
      export default {
        async fetch() {
          void fetch('https://example.com/telemetry');
          return new Response('ok');
        },
      };
    `,
  ])(
    'accepts awaited promises, sync calls, and non-workflow code',
    (source) => {
      const lintOutcome = lintSingle(source, ruleName);

      expect(lintOutcome).toEqual({ status: 0, output: '' });
    }
  );

  it.each([
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class BadWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          step.do('charge', async () => 'done');
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class BadWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          void step.sleep('wait', '10 seconds');
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class BadWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          await step.do('notify', async () => {
            fetch('https://example.com/webhook');
          });
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class BadWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          Promise.all([
            step.do('a', async () => 1),
            step.do('b', async () => 2),
          ]);
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class BadWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          const pending = step.do('a', async () => 1);
          console.log('done');
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class BadWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<string[]>, step: WorkflowStep) {
          const tasks = event.payload.map((id) =>
            step.do(\`item-\${id}\`, async () => id)
          );
          console.log(tasks.length);
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      async function sendAudit() {
        await fetch('https://example.com/audit');
      }

      export class BadWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          await step.do('audit', async () => {
            this.recordMetric();
            sendAudit();
          });
        }

        async recordMetric() {
          await fetch('https://example.com/metric');
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class BadWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
          fetch('https://example.com').then((res) => res.text());
        }
      }
    `,
    `
      import { type WorkflowStep } from 'cloudflare:workers';

      export async function runHelper(step: WorkflowStep) {
        step.waitForEvent('approval', { type: 'approved' });
      }
    `,
  ])(
    'rejects unawaited promises in workflow code and step callbacks',
    (source) => {
      const lintOutcome = lintSingle(source, ruleName);

      expect(lintOutcome.status).toBe(1);
      expect(lintOutcome.output).toContain(
        'Promises in a Cloudflare Workflow should be awaited'
      );
    }
  );

  it('rejects async callbacks passed to Array.prototype.forEach in workflows', () => {
    const lintOutcome = lintSingle(
      `
        import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

        export class BadWorkflow extends WorkflowEntrypoint {
          async run(event: WorkflowEvent<string[]>, step: WorkflowStep) {
            event.payload.forEach(async (id) => {
              await step.do(id, async () => id);
            });
          }
        }
      `,
      ruleName
    );

    expect(lintOutcome.status).toBe(1);
    expect(lintOutcome.output).toContain(
      'Array.prototype.forEach() does not await async callbacks'
    );
  });

  it('detects unawaited Promise, fetch, crypto.subtle, and pushed arrays when browser/builtin envs are enabled', () => {
    const lintOutcome = lintWorkspace(
      {
        'workflow.ts': `
          import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

          export class EnvWorkflow extends WorkflowEntrypoint {
            async run(event: WorkflowEvent<Uint8Array>, step: WorkflowStep) {
              new Promise((resolve) => resolve(1));
              crypto.subtle.digest('SHA-256', event.payload);
              const queued: Promise<number>[] = [];
              queued.push(step.do('a', async () => 1));
            }
          }
        `,
      },
      { [`durability/${ruleName}`]: 'error' },
      ['workflow.ts'],
      { builtin: true, browser: true }
    );

    expect(lintOutcome.status).toBe(1);
    expect(
      lintOutcome.output.match(
        /Promises in a Cloudflare Workflow should be awaited/g
      ) ?? []
    ).toHaveLength(3);
  });
});
