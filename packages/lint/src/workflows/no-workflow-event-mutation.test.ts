import { describe, expect, it } from 'vitest';

import { lintSingle } from '../test-helpers.ts';

const ruleName = 'no-workflow-event-mutation';

describe('no-workflow-event-mutation', () => {
  it.each([
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class ImmutableEventWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<{ count: number; tags: string[] }>, step: WorkflowStep) {
          let count = event.payload.count;
          count += 1;
          const nextPayload = { ...event.payload, count };
          const nextTags = [...event.payload.tags];
          nextTags.push('processed');
          const merged = Object.assign({}, event.payload, { count });
          await step.do('save', async () => ({ nextPayload, nextTags, merged }));
        }
      }
    `,
  ])('accepts cloning or reading workflow event and payload', (source) => {
    const lintOutcome = lintSingle(source, ruleName);

    expect(lintOutcome).toEqual({ status: 0, output: '' });
  });

  it.each([
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class MutateEventWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<{ status: string }>, step: WorkflowStep) {
          event.payload.status = 'paid';
          await step.do('save', async () => event.payload);
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class MutatePayloadArrayWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<{ tags: string[] }>, step: WorkflowStep) {
          const { payload } = event;
          await step.do('tag', async () => {
            payload.tags.push('done');
          });
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class DeletePayloadFieldWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<{ temp?: string }>, step: WorkflowStep) {
          delete event.payload.temp;
          await step.do('save', async () => event.payload);
        }
      }
    `,
    `
      import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

      export class ObjectAssignPayloadWorkflow extends WorkflowEntrypoint {
        async run(event: WorkflowEvent<{ status: string }>, step: WorkflowStep) {
          Object.assign(event.payload, { status: 'done' });
          await step.do('save', async () => event.payload);
        }
      }
    `,
    `
      import { type WorkflowEvent } from 'cloudflare:workers';

      export function touchEvent(ev: WorkflowEvent<{ count: number }>) {
        ev.payload.count++;
      }
    `,
  ])('rejects mutating the workflow event or its payload', (source) => {
    const lintOutcome = lintSingle(source, ruleName);

    expect(lintOutcome.status).toBe(1);
    expect(lintOutcome.output).toContain(
      'Do not mutate the workflow event or its payload'
    );
  });
});
