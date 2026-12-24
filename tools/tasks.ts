import type { UserConfig } from 'vite-plus';

export function workspaceInputs(...patterns: string[]) {
  return patterns.map((pattern) => ({ pattern, base: 'workspace' as const }));
}

export const sharedInputs = workspaceInputs(
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tools/tasks.ts'
);

const typescript = [
  { auto: true },
  'vite.config.ts',
  ...sharedInputs,
  ...workspaceInputs('packages/typescript-config/**'),
  '!dist/**',
];

export const checks = {
  'repo:lint': {
    command: 'pnpm run lint',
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
  'repo:typecheck': {
    command: 'pnpm run typecheck',
    input: typescript,
    output: [],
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
    command: 'pnpm run build',
    dependsOn: [
      'repo:clean',
      {
        task: 'repo:build',
        from: ['dependencies', 'devDependencies', 'peerDependencies'],
      },
    ],
    input: [
      ...typescript,
      // pnpm rewrites install timestamps and absolute paths even for an unchanged lockfile.
      ...workspaceInputs('!node_modules/.pnpm-workspace-state-v1.json'),
    ],
    output: ['dist/**'],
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
