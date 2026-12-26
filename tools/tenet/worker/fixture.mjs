import { workerd } from './workerd.mjs';

export { wasm, script } from './workerd.mjs';
export const worker = workerd();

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
