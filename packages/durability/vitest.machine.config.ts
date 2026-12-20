import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

// The machine tests run in a Worker of their own, so the Worker every other
// helper's tests share does not load XState, an optional peer dependency.
export default defineConfig({
  define:
    process.env['DURABILITY_DEV'] === '1' ? { __DURABILITY_DEV__: 'true' } : {},
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.machine.jsonc' },
    }),
  ],
  test: {
    include: ['tests/machine/**/*.test.ts'],
  },
});
