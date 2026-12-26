import { readFileSync } from 'node:fs';

export const wasm = readFileSync(
  'target/wasm32-unknown-unknown/release/tenet_worker.wasm'
);

export function runtimeOptions(path, contents) {
  return {
    compatibilityDate: '2026-06-30',
    compatibilityFlags: ['nodejs_compat'],
    modules: [
      {
        type: 'ESModule',
        path,
        contents,
      },
      {
        type: 'CompiledWasm',
        path: 'tenet_worker.wasm',
        contents: wasm,
      },
    ],
  };
}
