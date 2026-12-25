import {
  checks,
  clean,
  packageScript,
  runtimeEnv,
  sharedInputs,
  test,
  workspaceInputs,
} from '../tools/tasks';
import { references } from './scripts/references';

const referencePaths = references.map(({ output }) => output);

const input = [
  '*',
  'src/**',
  'public/**',
  'scripts/**',
  'tests/**',
  ...sharedInputs,
  ...workspaceInputs(
    'packages/*/README.md',
    'examples/**/*.ts',
    'packages/durability/src/**/*.ts',
    'packages/durability/tests/**/*.ts'
  ),
  ...referencePaths.map((path) => `!${path}`),
];

export default {
  run: {
    tasks: {
      'repo:lint': checks['repo:lint'],
      'repo:clean': clean,
      'repo:build': {
        command: packageScript('build'),
        dependsOn: ['repo:clean'],
        cache: {
          input,
          env: [...runtimeEnv, 'CI', 'NODE_ENV', 'TZ'],
          output: ['dist/**', ...referencePaths],
        },
      },
      'repo:typecheck': {
        command: packageScript('typecheck'),
        cache: {
          env: runtimeEnv,
          input,
          output: referencePaths,
        },
      },
      'repo:test': test,
    },
  },
};
