import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

export const wasm = readFileSync(
  'target/wasm32-unknown-unknown/release/tenet_worker.wasm'
);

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

export const worker = new Miniflare({
  compatibilityDate: '2026-06-30',
  compatibilityFlags: ['nodejs_compat'],
  modules: [
    { type: 'ESModule', path: 'worker.mjs', contents: script },
    { type: 'CompiledWasm', path: 'tenet_worker.wasm', contents: wasm },
  ],
  durableObjects: { PROJECTS: { className: 'Workspace', useSQLite: true } },
});

export const put = 'put(value: Value): void {}';
export const entry = 'services/store/api.ts';
export const url = 'http://localhost/compare';

export function revision(type, methods = put) {
  return {
    entrypoints: [entry],
    files: [
      [
        entry,
        `import { DurableObject } from 'cloudflare:workers';
import type { Input as Value } from '../../shared';
export class Counter extends DurableObject {
  ${methods}
}`,
      ],
      [
        'shared/index.ts',
        `export type { Payload as Input } from './model.js';`,
      ],
      ['shared/model.ts', `export type Payload = ${type};`],
    ],
  };
}

export const base = revision('string');
export const changed = revision('number');

export function compare(head, baseline = base) {
  return worker.dispatchFetch(url, {
    method: 'POST',
    body: JSON.stringify({ base: baseline, head }),
  });
}
