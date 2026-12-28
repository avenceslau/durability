import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

const wasmPath = 'target/wasm32-unknown-unknown/release/tenet_worker.wasm';
export const wasm = readFileSync(wasmPath);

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
    compatibilityDate: '2026-06-30',
    compatibilityFlags: ['nodejs_compat'],
    modules: [
      { type: 'ESModule', path: 'src/worker.mjs', contents: script },
      { type: 'CompiledWasm', path: wasmPath, contents: wasm },
    ],
    durableObjects: { PROJECTS: { className: 'Workspace', useSQLite: true } },
    outboundService,
  });
}
