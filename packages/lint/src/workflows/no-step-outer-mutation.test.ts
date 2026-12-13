import { describe, expect, it } from 'vitest';

import {
  cleanOutcome,
  reportedOutcome,
  lintSingle,
  workflowRun,
} from '../test-helpers.ts';

const ruleName = 'no-step-outer-mutation';

describe('no-step-outer-mutation', () => {
  it.each([
    workflowRun(`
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
    `),
    workflowRun(`
      await step.do('cleanup', async () => {
        await this.env.KV.delete(event.payload);
        await this.env.CACHE.set(event.payload, 'done');
      });
    `),
  ])(
    'accepts callback-local mutations, outer updates outside step.do, and env binding calls',
    (source) => {
      expect(lintSingle(source, ruleName)).toEqual(cleanOutcome);
    }
  );

  it.each([
    workflowRun(`
      let count = 0;
      await step.do('inc', async () => {
        count += 1;
      });
      return count;
    `),
    workflowRun(`
      const items: string[] = [];
      await step.do('collect', async () => {
        items.push(event.payload);
      });
      return items;
    `),
    workflowRun(`
      const items: string[] = [];
      await step.do('collect', async () => {
        const ref = items;
        ref.push(event.payload);
      });
      return items;
    `),
    workflowRun(
      `
      await step.do('inc', async () => {
        this.count += 1;
      });
    `,
      { members: '  count = 0;' }
    ),
    workflowRun(
      `
      await step.do('cache', async () => {
        cache.set('last', event.payload);
      });
    `,
      { preamble: 'const cache = new Map<string, string>();' }
    ),
    workflowRun(`
      const state: Record<string, boolean> = {};
      await step.do('assign', async () => {
        Object.assign(state, { done: true });
      });
      return state;
    `),
  ])(
    'rejects writes and mutating calls on outer captured state inside step.do()',
    (source) => {
      expect(lintSingle(source, ruleName)).toEqual(
        reportedOutcome('Do not mutate outer state')
      );
    }
  );
});
