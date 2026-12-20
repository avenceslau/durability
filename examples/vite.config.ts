import { checks, test } from '../tools/tasks';

export default {
  run: {
    tasks: {
      ...checks,
      'repo:test': {
        ...test,
        dependsOn: [{ task: 'repo:build', from: 'dependencies' }],
      },
    },
  },
};
