import { describe, expect, it } from 'vitest';

import {
  cleanOutcome,
  reportedOutcome,
  lintSingle,
  workflowRun,
} from '../test-helpers.ts';

const ruleName = 'no-workflow-event-mutation';

describe('no-workflow-event-mutation', () => {
  it('accepts cloning or reading workflow event and payload', () => {
    const source = workflowRun(`
      let count = event.payload.count;
      count += 1;
      const nextPayload = { ...event.payload, count };
      const nextTags = [...event.payload.tags];
      nextTags.push('processed');
      const merged = Object.assign({}, event.payload, { count });
      await step.do('save', async () => ({ nextPayload, nextTags, merged }));
    `);

    expect(lintSingle(source, ruleName)).toEqual(cleanOutcome);
  });

  it.each([
    workflowRun(`
      event.payload.status = 'paid';
      await step.do('save', async () => event.payload);
    `),
    workflowRun(`
      const { payload } = event;
      await step.do('tag', async () => {
        payload.tags.push('done');
      });
    `),
    workflowRun(`
      delete event.payload.temp;
      await step.do('save', async () => event.payload);
    `),
    workflowRun(`
      Object.assign(event.payload, { status: 'done' });
      await step.do('save', async () => event.payload);
    `),
    `
      import { type WorkflowEvent } from 'cloudflare:workers';

      export function touchEvent(ev: WorkflowEvent<{ count: number }>) {
        ev.payload.count++;
      }
    `,
  ])('rejects mutating the workflow event or its payload', (source) => {
    expect(lintSingle(source, ruleName)).toEqual(
      reportedOutcome('Do not mutate the workflow event or its payload')
    );
  });
});
