import { describe, expect, it } from 'vitest';

import {
  cleanOutcome,
  reportedOutcome,
  lintSingle,
  lintWorkspace,
  workflowRun,
} from '../test-helpers.ts';

const ruleName = 'workflow-await-promises';
const unawaitedMessage = 'Promises in a Cloudflare Workflow should be awaited';

describe('workflow-await-promises', () => {
  it.each([
    workflowRun(`
      const customer = await step.do('load', async () => {
        const response = await fetch('https://example.com');
        return response;
      });
      await step.sleep('pause', '5 seconds');
      await step.sleepUntil('deadline', new Date());
      await step.waitForEvent('paid', { type: 'paid' });
      return customer;
    `),
    workflowRun(`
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
    `),
    workflowRun(
      `
      console.log('starting');
      const labels = event.payload.map((item) => formatLabel(item));
      const id = this.env.COUNTER.idFromName('main');
      const result = await step.do('compute', async () => {
        console.log(labels, id);
        return labels.join(',');
      });
      return result;
    `,
      {
        preamble: `function formatLabel(value: string) {
  return value.trim().toUpperCase();
}`,
      }
    ),
    workflowRun(`
      let task;
      if (event.payload) {
        task = step.do('a', async () => 1);
      } else {
        task = step.do('b', async () => 2);
      }
      return await task;
    `),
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
      expect(lintSingle(source, ruleName)).toEqual(cleanOutcome);
    }
  );

  it.each([
    workflowRun("step.do('charge', async () => 'done');"),
    workflowRun("void step.sleep('wait', '10 seconds');"),
    workflowRun(`
      await step.do('notify', async () => {
        fetch('https://example.com/webhook');
      });
    `),
    workflowRun(`
      Promise.all([
        step.do('a', async () => 1),
        step.do('b', async () => 2),
      ]);
    `),
    workflowRun(`
      const pending = step.do('a', async () => 1);
      console.log('done');
    `),
    workflowRun(`
      const tasks = event.payload.map((id) =>
        step.do(\`item-\${id}\`, async () => id)
      );
      console.log(tasks.length);
    `),
    workflowRun(
      `
      await step.do('audit', async () => {
        this.recordMetric();
        sendAudit();
      });
    `,
      {
        preamble: `async function sendAudit() {
  await fetch('https://example.com/audit');
}`,
        members: `
  async recordMetric() {
    await fetch('https://example.com/metric');
  }`,
      }
    ),
    workflowRun("fetch('https://example.com').then((res) => res.text());"),
    `
      import { type WorkflowStep } from 'cloudflare:workers';

      export async function runHelper(step: WorkflowStep) {
        step.waitForEvent('approval', { type: 'approved' });
      }
    `,
  ])(
    'rejects unawaited promises in workflow code and step callbacks',
    (source) => {
      expect(lintSingle(source, ruleName)).toEqual(
        reportedOutcome(unawaitedMessage)
      );
    }
  );

  it('rejects async callbacks passed to Array.prototype.forEach in workflows', () => {
    const source = workflowRun(`
      event.payload.forEach(async (id) => {
        await step.do(id, async () => id);
      });
    `);

    expect(lintSingle(source, ruleName)).toEqual(
      reportedOutcome(
        'Array.prototype.forEach() does not await async callbacks'
      )
    );
  });

  it('detects unawaited Promise, fetch, crypto.subtle, and pushed arrays when browser/builtin envs are enabled', () => {
    const source = workflowRun(`
      new Promise((resolve) => resolve(1));
      crypto.subtle.digest('SHA-256', event.payload);
      const queued: Promise<number>[] = [];
      queued.push(step.do('a', async () => 1));
    `);

    const lintOutcome = lintWorkspace(
      { 'workflow.ts': source },
      { [`durability/${ruleName}`]: 'error' },
      ['workflow.ts'],
      { builtin: true, browser: true }
    );

    expect(lintOutcome.status).toBe(1);
    expect(lintOutcome.output.split(unawaitedMessage)).toHaveLength(4);
  });
});
