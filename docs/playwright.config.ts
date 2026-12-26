import { defineConfig, devices } from '@playwright/test';

const playground = process.env.TENET_PLAYGROUND === '1';
const baseURL = playground ? 'http://127.0.0.1:8793' : 'http://localhost:8793';

export default defineConfig({
  testDir: playground ? './tests/tenet' : './tests/browser',
  fullyParallel: true,
  workers: 4,
  expect: { timeout: 15_000 },
  use: {
    baseURL,
    ...devices['Desktop Chrome'],
    colorScheme: 'light',
  },
  webServer: {
    command: playground
      ? 'node scripts/tenet/preview.mjs'
      : 'pnpm preview --port 8793',
    url: baseURL,
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
