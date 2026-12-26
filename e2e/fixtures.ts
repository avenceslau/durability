import { check } from './getting-started/check.ts';

export const fixtures = new Map([
  ['getting-started', { main: './getting-started/worker.ts', check }],
]);
