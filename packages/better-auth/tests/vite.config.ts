import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [
    cloudflare({ configPath: './tests/wrangler.json', remoteBindings: false }),
  ],
  build: { outDir: '.wrangler/vite-test' },
});
