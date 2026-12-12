import { describe, expect, it } from 'vitest';

import { lintSingle } from '../test-helpers.ts';

const ruleName = 'no-nondeterminism-outside-step';

describe('no-nondeterminism-outside-step', () => {
  it.each([
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class DeterministicWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<{ scheduledAt: string }>, step: WorkflowStep) {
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
        }
      }
    `,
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
      const lintOutcome = lintSingle(source, ruleName);

      expect(lintOutcome).toEqual({ status: 0, output: '' });
    }
  );

  it.each([
    [
      'Date.now()',
      `
        import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

        export class BadWorkflow extends WorkflowEntrypoint {
          async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
            const now = Date.now();
            await step.do('save', async () => now);
          }
        }
      `,
    ],
    [
      'new Date()',
      `
        import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

        export class BadWorkflow extends WorkflowEntrypoint {
          async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
            const now = new Date();
            await step.do('save', async () => now.toISOString());
          }
        }
      `,
    ],
    [
      'Math.random()',
      `
        import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

        export class BadWorkflow extends WorkflowEntrypoint {
          async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
            const sample = Math.random();
            await step.do('save', async () => sample);
          }
        }
      `,
    ],
    [
      'crypto.randomUUID()',
      `
        import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

        export class BadWorkflow extends WorkflowEntrypoint {
          async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
            const id = crypto.randomUUID();
            await step.do('save', async () => id);
          }
        }
      `,
    ],
    [
      'performance.now()',
      `
        import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

        export class BadWorkflow extends WorkflowEntrypoint {
          async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
            const started = performance.now();
            await step.do('save', async () => started);
          }
        }
      `,
    ],
    [
      'randomUUID()',
      `
        import { randomUUID } from 'node:crypto';
        import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

        export class BadWorkflow extends WorkflowEntrypoint {
          async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
            const id = randomUUID();
            await step.do('save', async () => id);
          }
        }
      `,
    ],
  ])('rejects %s outside a step.do() callback', (api, source) => {
    const lintOutcome = lintSingle(source, ruleName);

    expect(lintOutcome.status).toBe(1);
    expect(lintOutcome.output).toContain(
      `Avoid non-deterministic ${api} outside a step.do() callback`
    );
  });
});
