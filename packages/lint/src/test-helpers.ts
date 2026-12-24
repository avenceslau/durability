import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, inject } from 'vitest';

export const pluginPath = fileURLToPath(new URL('./index.ts', import.meta.url));

export const opinionatedCfPresetPath = fileURLToPath(
  new URL('../opinionated-cf.json', import.meta.url)
);

export const workflowsPresetPath = fileURLToPath(
  new URL('../workflows.json', import.meta.url)
);

export const oxlintPath = resolve(process.cwd(), 'node_modules/.bin/oxlint');

export const workerSource = `export default { fetch() { return new Response('ok'); } };\n`;

export type RuleConfigEntry =
  | string
  | [string, Record<string, string | string[]>];

type TestOxlintConfig = {
  env?: Record<string, boolean>;
  jsPlugins: { name: string; specifier: string }[];
  rules: Record<string, RuleConfigEntry>;
};

export const writeFiles = (root: string, files: Record<string, string>) => {
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = join(root, relativePath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
  }
};

export const workerFiles = (dir: string, name: string) => ({
  [`${dir}/wrangler.jsonc`]: JSON.stringify({ name, main: 'src/index.ts' }),
  [`${dir}/src/index.ts`]: workerSource,
});

export const lintWorkspace = (
  files: Record<string, string>,
  rules: Record<string, RuleConfigEntry>,
  targets: string[],
  env?: Record<string, boolean>
) => {
  const directory = mkdtempSync(join(tmpdir(), 'durability-lint-cf-'));
  writeFiles(directory, files);

  const configPath = join(directory, '.oxlintrc.json');

  const config: TestOxlintConfig = {
    jsPlugins: [{ name: 'durability', specifier: inject('lintPlugin') }],
    rules: {
      'no-unused-vars': 'off',
      ...rules,
    },
  };

  if (env) {
    config.env = env;
  }

  writeFileSync(configPath, JSON.stringify(config));

  try {
    const spawnOutput = spawnSync(
      oxlintPath,
      [
        '--threads=1',
        '--config',
        configPath,
        '--format',
        'unix',
        ...targets.map((target) => join(directory, target)),
      ],
      { cwd: directory, encoding: 'utf8' }
    );

    return {
      status: spawnOutput.status,
      output: `${spawnOutput.stdout}${spawnOutput.stderr}`,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

type WorkflowSourceOptions = {
  members?: string;
  preamble?: string;
};

/** Wraps `body` in a `WorkflowEntrypoint` whose `run(event, step)` it becomes. */
export const workflowRun = (
  body: string,
  options: WorkflowSourceOptions = {}
) => `
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
${options.preamble ?? ''}
export class TestWorkflow extends WorkflowEntrypoint {
  async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
${body}
  }
${options.members ?? ''}
}
`;

export const cleanOutcome = { status: 0, output: '' };

export const reportedOutcome = (message: string) => ({
  status: 1,
  output: expect.stringContaining(message),
});

export const lintSingle = (
  source: string,
  rule: string,
  filename = 'worker.ts'
) =>
  lintWorkspace({ [filename]: source }, { [`durability/${rule}`]: 'error' }, [
    filename,
  ]);
