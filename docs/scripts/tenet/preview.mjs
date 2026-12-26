import { preview } from 'astro';
import { fileURLToPath } from 'node:url';
import { syntheticGitHub } from './fixture.mjs';

// The Worker harness resolves its Wasm and esbuild entrypoint from the Worker directory.
process.chdir(
  fileURLToPath(new URL('../../../tools/tenet/worker/', import.meta.url))
);

const { workerd } = await import('../../../tools/tenet/worker/workerd.mjs');
const live = process.argv.includes('--public-github');
const worker = workerd(live ? undefined : syntheticGitHub());
const endpoint = await worker.ready;

process.chdir(fileURLToPath(new URL('../../', import.meta.url)));

try {
  const server = await preview({
    server: { host: '127.0.0.1', port: 8793 },
    vite: { preview: { proxy: { '^/github$': endpoint.origin } } },
  });

  console.log(live ? 'Reading public GitHub' : 'Offline GitHub fixtures only');
  await server.closed();
} finally {
  await worker.dispose();
}
