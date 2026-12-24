import { availableParallelism } from 'node:os';
import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig, type ViteUserConfig } from 'vitest/config';

const test: ViteUserConfig['test'] = {
  include: ['tests/**/*.test.ts'],
  // These run in their own Worker; see vitest.machine.config.ts.
  exclude: ['tests/machine/**'],
};

// Limit simultaneous workerd startups without raising Vitest's lower watch-mode default.
const maxWorkers = 6;

if (availableParallelism() > 2 * maxWorkers) {
  test.maxWorkers = maxWorkers;
}

export default defineConfig({
  define:
    process.env['DURABILITY_DEV'] === '1' ? { __DURABILITY_DEV__: 'true' } : {},
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.test.jsonc' },
    }),
  ],
  test,
});
