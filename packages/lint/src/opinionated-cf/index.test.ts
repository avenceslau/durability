import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import plugin, { categories } from '../index.ts';
import {
  lintWorkspace,
  opinionatedCfPresetPath,
  oxlintPath,
  pluginPath,
  workflowsPresetPath,
  writeFiles,
  cleanOutcome,
} from '../test-helpers.ts';

describe('opt-in categories', () => {
  const expectedOpinionatedCfRules: (keyof typeof plugin.rules)[] = [
    'no-zero-retries',
    'one-durable-object-per-worker',
    'require-hono',
    'service-worker-layout',
    'workflow-await-promises',
  ];

  const expectedWorkflowsRules: (keyof typeof plugin.rules)[] = [
    'await-workflow-steps',
    'deterministic-step-name',
    'no-console-outside-step',
    'no-nested-steps',
    'no-nondeterminism-outside-step',
    'no-step-outer-mutation',
    'no-unsafe-promise-race',
    'no-workflow-event-mutation',
  ];

  it('exposes opinionated-cf and workflows categories and matching JSON presets', () => {
    expect(Object.keys(categories).sort()).toEqual([
      'opinionated-cf',
      'workflows',
    ]);

    const opinionatedCf = categories['opinionated-cf'];
    expect(opinionatedCf.jsPlugins).toEqual([
      { name: 'durability', specifier: '@durability/lint' },
    ]);
    expect(Object.keys(opinionatedCf.rules).sort()).toEqual(
      expectedOpinionatedCfRules.map((rule) => `durability/${rule}`).sort()
    );
    expect(Object.values(opinionatedCf.rules)).toEqual([
      'error',
      'error',
      'error',
      'error',
      'error',
    ]);

    for (const ruleName of expectedOpinionatedCfRules) {
      const rule = plugin.rules[ruleName];
      expect(rule).toBeDefined();
      expect('docs' in rule.meta ? rule.meta.docs : undefined).toMatchObject({
        category: 'opinionated-cf',
      });
    }

    expect(JSON.parse(readFileSync(opinionatedCfPresetPath, 'utf8'))).toEqual(
      opinionatedCf
    );

    const workflows = categories.workflows;
    expect(workflows.jsPlugins).toEqual([
      { name: 'durability', specifier: '@durability/lint' },
    ]);
    expect(Object.keys(workflows.rules).sort()).toEqual(
      expectedWorkflowsRules.map((rule) => `durability/${rule}`).sort()
    );
    expect(workflows.rules['durability/no-console-outside-step']).toBe('warn');

    for (const ruleName of expectedWorkflowsRules) {
      const rule = plugin.rules[ruleName];
      expect(rule).toBeDefined();
      expect('docs' in rule.meta ? rule.meta.docs : undefined).toMatchObject({
        category: 'workflows',
      });

      const expectedSeverity =
        ruleName === 'no-console-outside-step' ? 'warn' : 'error';

      expect(workflows.rules[`durability/${ruleName}`]).toBe(expectedSeverity);
    }

    expect(JSON.parse(readFileSync(workflowsPresetPath, 'utf8'))).toEqual(
      workflows
    );
  });

  it('supports opting into both categories via oxlint JS config extends', () => {
    const directory = mkdtempSync(join(tmpdir(), 'durability-lint-cfg-'));

    writeFiles(directory, {
      'src/index.ts': `
        import { DurableObject } from 'cloudflare:workers';
        export class First extends DurableObject {}
        export class Second extends DurableObject {}
        export default { fetch() { return new Response('ok'); } };
      `,
      'oxlint.config.mjs': `
        import { categories } from ${JSON.stringify(pluginPath)};
        export default {
          extends: [
            {
              ...categories['opinionated-cf'],
              jsPlugins: [{ name: 'durability', specifier: ${JSON.stringify(pluginPath)} }],
            },
            {
              ...categories.workflows,
              jsPlugins: [{ name: 'durability', specifier: ${JSON.stringify(pluginPath)} }],
            },
          ],
          rules: { 'no-unused-vars': 'off' },
        };
      `,
    });

    try {
      const spawnOutput = spawnSync(
        oxlintPath,
        [
          '--config',
          join(directory, 'oxlint.config.mjs'),
          '--format',
          'unix',
          join(directory, 'src/index.ts'),
        ],
        { cwd: directory, encoding: 'utf8' }
      );

      expect(spawnOutput.status).toBe(1);
      expect(`${spawnOutput.stdout}${spawnOutput.stderr}`).toContain(
        'exports multiple Durable Object classes'
      );
      expect(`${spawnOutput.stdout}${spawnOutput.stderr}`).toContain(
        'route inbound fetch requests through a Hono app'
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps existing defaults unchanged when opt-in categories are not enabled', () => {
    const lintOutcome = lintWorkspace(
      {
        'worker.ts': `
          import { DurableObject, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
          export class First extends DurableObject {}
          export class Second extends DurableObject {}
          export class MyWorkflow extends WorkflowEntrypoint {
            async run(event: WorkflowEvent<{ count: number }>, step: WorkflowStep) {
              console.log(Date.now());
              event.payload.count += 1;
              step.do('a', { retries: { limit: 0, delay: '1s' } }, async () => 1);
            }
          }
          export default { fetch() { return new Response('ok'); } };
        `,
      },
      { 'durability/abort-after-sync': 'error' },
      ['worker.ts']
    );

    expect(lintOutcome).toEqual(cleanOutcome);
  });

  it('avoids duplicate diagnostics when opinionated-cf and workflows are both enabled', () => {
    const combinedRules = {
      ...categories['opinionated-cf'].rules,
      ...categories.workflows.rules,
      'durability/service-worker-layout': 'off',
    };

    const lintOutcome = lintWorkspace(
      {
        'workflow.ts': `
          import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

          export class OverlapWorkflow extends WorkflowEntrypoint {
            async run(event: WorkflowEvent<{ count: number }>, step: WorkflowStep) {
              // 1. Dangling step promise -> reported once by await-workflow-steps (not workflow-await-promises).
              step.do('dangling', async () => 1);

              // 2. Non-step unawaited promise -> reported once by workflow-await-promises.
              fetch('https://example.com/hook');

              // 3. Non-deterministic step name -> reported once by deterministic-step-name (not no-nondeterminism-outside-step).
              await step.do(\`job-\${Date.now()}\`, async () => 1);

              // 4. Event mutation inside step.do -> reported once by no-workflow-event-mutation (not no-step-outer-mutation).
              await step.do('mutate-event', async () => {
                event.payload.count += 1;
              });

              // 5. Unawaited nested step -> reported once by no-nested-steps (not await-workflow-steps/workflow-await-promises).
              await step.do('outer', async () => {
                step.sleep('inner-wait', '5 seconds');
              });
            }
          }
        `,
      },
      combinedRules,
      ['workflow.ts']
    );

    expect(lintOutcome.status).toBe(1);

    const diagnosticLines = lintOutcome.output
      .trim()
      .split('\n')
      .filter((line) => line.includes('workflow.ts:'));

    expect(diagnosticLines).toHaveLength(5);
    expect(lintOutcome.output).toContain('durability(await-workflow-steps)');
    expect(lintOutcome.output).toContain('durability(workflow-await-promises)');
    expect(lintOutcome.output).toContain('durability(deterministic-step-name)');
    expect(lintOutcome.output).not.toContain(
      'durability(no-nondeterminism-outside-step)'
    );
    expect(lintOutcome.output).toContain(
      'durability(no-workflow-event-mutation)'
    );
    expect(lintOutcome.output).not.toContain(
      'durability(no-step-outer-mutation)'
    );
    expect(lintOutcome.output).toContain('durability(no-nested-steps)');
  });
});
