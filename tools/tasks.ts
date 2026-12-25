import type { UserConfig } from 'vite-plus';

export function workspaceInputs(...patterns: string[]) {
  return patterns.map((pattern) => ({ pattern, base: 'workspace' as const }));
}

export const sharedInputs = workspaceInputs(
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tools/tasks.ts',
  // pnpm can keep packages here or in a directory shared by all checkouts. The
  // lockfile identifies them either way.
  '!node_modules/**'
);

const [nodeMajorVersion] = process.versions.node.split('.');

type CacheOptions = {
  env?: string[];
  input: (
    | string
    | { auto: boolean }
    | { pattern: string; base: 'package' | 'workspace' }
  )[];
  output: string[];
  remote?: boolean;
};

/**
 * Runs a package script and caches its result. Vite+ doesn't track the Node.js
 * version, so the command includes it to keep a result from being reused by
 * another major version.
 */
export function cachedScript(name: string, cache: CacheOptions) {
  return {
    command: `TASK_NODE_VERSION=${nodeMajorVersion} pnpm run ${name}`,
    cache: {
      ...cache,
      env: ['NODE_OPTIONS', ...(cache.env ?? [])],
    },
  };
}

const typescript = [
  { auto: true },
  'vite.config.ts',
  ...sharedInputs,
  ...workspaceInputs('packages/typescript-config/**'),
  '!dist/**',
];

export const checks = {
  'repo:lint': cachedScript('lint', {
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
  }),
  'repo:typecheck': cachedScript('typecheck', {
    input: typescript,
    output: [],
  }),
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
    dependsOn: [
      'repo:clean',
      {
        task: 'repo:build',
        from: ['dependencies', 'devDependencies', 'peerDependencies'],
      },
    ],
    ...cachedScript('build', {
      input: typescript,
      output: ['dist/**'],
    }),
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
