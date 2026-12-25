import {
  cachedScript,
  checks,
  clean,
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
        dependsOn: ['repo:clean'],
        ...cachedScript('build', {
          input,
          env: ['CI', 'NODE_ENV', 'TZ'],
          output: ['dist/**', ...referencePaths],
          // Previews and deployments publish this output, so never share it.
          remote: false,
        }),
      },
      'repo:typecheck': cachedScript('typecheck', {
        input,
        output: referencePaths,
      }),
      'repo:test': test,
    },
  },
};
