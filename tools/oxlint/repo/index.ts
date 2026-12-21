import { eslintCompatPlugin } from '@oxlint/plugins';
import { noUndefinedRule } from './no-undefined.ts';
import { noUndefinedSuppressionRule } from './no-undefined-suppression.ts';

const repoPlugin = eslintCompatPlugin({
  meta: { name: 'repo' },
  rules: {
    'no-undefined': noUndefinedRule,
    'no-undefined-suppression': noUndefinedSuppressionRule,
  },
});

export default repoPlugin;
