import { buildCategory } from '../categories.ts';
import { noZeroRetriesRule } from './no-zero-retries.ts';
import { oneDurableObjectPerWorkerRule } from './one-durable-object-per-worker.ts';
import { serviceWorkerLayoutRule } from './service-worker-layout.ts';
import { workflowAwaitPromisesRule } from './workflow-await-promises.ts';

export const opinionatedCfRules = {
  'no-zero-retries': noZeroRetriesRule,
  'one-durable-object-per-worker': oneDurableObjectPerWorkerRule,
  'service-worker-layout': serviceWorkerLayoutRule,
  'workflow-await-promises': workflowAwaitPromisesRule,
};

export const opinionatedCfCategory = buildCategory(opinionatedCfRules);
