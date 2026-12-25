import type { UserConfig } from 'vite-plus';

export function workspaceInputs(...patterns: string[]) {
  return patterns.map((pattern) => ({ pattern, base: 'workspace' as const }));
}

export const sharedInputs = workspaceInputs(
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tools/tasks.ts'
);

/**
 * Runs a package script with the Node.js version in its command, so that the
 * cache never reuses a result from another version. Vite+ doesn't track it.
 */
export function packageScript(name: string) {
  return `TASK_NODE_VERSION=${process.version} pnpm run ${name}`;
}

/** Variables that reach every cached task, and can change what Node.js runs. */
export const runtimeEnv = ['NODE_OPTIONS'];

const typescript = [
  { auto: true },
  'vite.config.ts',
  ...sharedInputs,
  ...workspaceInputs('packages/typescript-config/**'),
  '!dist/**',
];

export const checks = {
  'repo:lint': {
    command: packageScript('lint'),
    cache: {
      env: runtimeEnv,
      input: [
        { auto: true },
        'vite.config.ts',
        ...sharedInputs,
        ...workspaceInputs(
          '.oxlintrc.json',
          'tools/oxlint/**',
          'packages/lint/src/**'
        ),
      ],
      output: [],
    },
  },
  'repo:typecheck': {
    command: packageScript('typecheck'),
    cache: {
      env: runtimeEnv,
      input: typescript,
      output: [],
    },
  },
};

// A cache hit overlays files without removing outputs from an older build.
export const clean = {
  command: 'rm -rf dist',
  cache: false,
};

export const libraryTasks = {
  ...checks,
  'repo:clean': clean,
  'repo:build': {
    command: packageScript('build'),
    dependsOn: [
      'repo:clean',
      {
        task: 'repo:build',
        from: ['dependencies', 'devDependencies', 'peerDependencies'],
      },
    ],
    cache: {
      env: runtimeEnv,
      input: typescript,
      output: ['dist/**'],
    },
  },
} satisfies NonNullable<UserConfig['run']>['tasks'];

export const test = {
  command: 'pnpm run test',
  dependsOn: ['repo:build'],
  cache: false,
};

export const library = {
  run: {
    tasks: {
      ...libraryTasks,
      'repo:test': test,
    },
  },
} satisfies UserConfig;
