import { eslintCompatPlugin } from '@oxlint/plugins';
import { noUndefinedResolvedConfigRule } from './no-undefined-resolved-config.ts';

const repoPlugin = eslintCompatPlugin({
  meta: { name: 'repo' },
  rules: {
    'no-undefined-resolved-config': noUndefinedResolvedConfigRule,
  },
});

export default repoPlugin;
