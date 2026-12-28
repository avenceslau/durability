import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { runtimeOptions } from './miniflare.mjs';

export { wasm } from './miniflare.mjs';

const { outputFiles } = await build({
  entryPoints: ['src/worker.ts'],
  format: 'esm',
  bundle: true,
  minify: true,
  write: false,
  alias: {
    'node:fs/promises': 'worker-fs-mount/fs',
    'node:fs': 'worker-fs-mount/fs-sync',
    // The packages import bare fs for unmounted paths; workerd needs the prefix.
    fs: 'node:fs',
  },
  external: ['cloudflare:workers', 'node:*', '*.wasm'],
});

export const script = outputFiles[0].text;

export function workerd(outboundService) {
  return new Miniflare({
    ...runtimeOptions('worker.mjs', script),
    durableObjects: { PROJECTS: { className: 'Workspace', useSQLite: true } },
    outboundService,
  });
}
