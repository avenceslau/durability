import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { OxlintConfig } from 'oxlint';
import { describe, expect, expectTypeOf, it } from 'vitest';

import plugin, { categories, durability } from './index.ts';
import { oxlintPath, workflowRun, writeFiles } from './test-helpers.ts';

describe('durability', () => {
  const workflows = categories.workflows.rules;
  const opinionatedCf = categories['opinionated-cf'].rules;

  it('enables only core rules as errors by default', () => {
    const config = durability();
    expectTypeOf(config).toExtend<OxlintConfig>();
    expect(config.jsPlugins).toEqual([
      { name: 'durability', specifier: '@durability/lint' },
    ]);

    const core = Object.keys(plugin.rules)
      .map((name) => `durability/${name}`)
      .filter((id) => !(id in workflows || id in opinionatedCf));

    expect(Object.keys(config.rules).sort()).toEqual(core.sort());
    expect(Object.values(config.rules)).toEqual(core.map(() => 'error'));
  });

  it('combines all groups once with their preset severities', () => {
    const config = durability({ all: true });
    expect(config).toEqual(
      durability({ workflows: true, opinionatedCf: true })
    );
    expect(config.jsPlugins).toHaveLength(1);
    expect(config.rules).toEqual({
      ...durability().rules,
      ...workflows,
      ...opinionatedCf,
    });
    expect(config.rules['durability/no-console-outside-step']).toBe('warn');
  });

  it('lets explicit group choices override the defaults and all', () => {
    expect(durability({ core: false, workflows: true }).rules).toEqual(
      workflows
    );
    expect(durability({ all: true, opinionatedCf: false }).rules).toEqual({
      ...durability().rules,
      ...workflows,
    });

    const architectureOnly = durability({
      all: true,
      core: false,
      workflows: false,
    });

    expect(architectureOnly.rules).toEqual(opinionatedCf);
  });

  it('keeps changes to one config out of the presets and subsequent calls', () => {
    const config = durability({ all: true });
    config.rules['durability/no-console-outside-step'] = 'off';
    config.jsPlugins.pop();

    const next = durability({ all: true });

    expect(workflows['durability/no-console-outside-step']).toBe('warn');
    expect(next.jsPlugins).toHaveLength(1);
    expect(next.rules['durability/no-console-outside-step']).toBe('warn');
  });

  it('runs in oxlint.config.ts with individual rule overrides', () => {
    const directory = mkdtempSync(join(process.cwd(), 'durability-lint-'));

    try {
      writeFiles(directory, {
        'oxlint.config.ts': `
          import { defineConfig } from 'oxlint';
          import { durability } from '@durability/lint';

          export default defineConfig({
            extends: [durability({ all: true })],
            rules: { 'durability/service-worker-layout': 'off' },
          });
        `,
        'wrangler.jsonc': JSON.stringify({ name: 'worker', main: 'worker.ts' }),
        'worker.ts': workflowRun(`
          console.log(event);
          step.do('dangling', async () => 1);
          fetch('https://example.com');
        `),
      });

      const oxlint = spawnSync(
        oxlintPath,
        ['--config', 'oxlint.config.ts', '--format', 'unix', 'worker.ts'],
        { cwd: directory, encoding: 'utf8' }
      );

      const output = `${oxlint.stdout}${oxlint.stderr}`;
      const diagnostics = output.match(/\[\w+\/durability\([^)]+\)\]/g);

      expect(oxlint.status).toBe(1);
      expect(diagnostics?.sort()).toEqual([
        '[Error/durability(await-workflow-steps)]',
        '[Error/durability(workflow-await-promises)]',
        '[Warning/durability(no-console-outside-step)]',
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
