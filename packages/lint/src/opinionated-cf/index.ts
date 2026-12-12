import { noZeroRetriesRule } from './no-zero-retries.ts';
import { oneDurableObjectPerWorkerRule } from './one-durable-object-per-worker.ts';
import { serviceWorkerLayoutRule } from './service-worker-layout.ts';
import { workflowAwaitPromisesRule } from './workflow-await-promises.ts';

export type CategoryConfig = {
  jsPlugins: { name: string; specifier: string }[];
  rules: Record<string, 'off' | 'warn' | 'error'>;
};

export const opinionatedCfRules = {
  'no-zero-retries': noZeroRetriesRule,
  'one-durable-object-per-worker': oneDurableObjectPerWorkerRule,
  'service-worker-layout': serviceWorkerLayoutRule,
  'workflow-await-promises': workflowAwaitPromisesRule,
};

const categoryRuleEntries: [string, 'error'][] = Object.keys(
  opinionatedCfRules
).map((ruleName) => [`durability/${ruleName}`, 'error']);

export const opinionatedCfCategory: CategoryConfig = {
  jsPlugins: [{ name: 'durability', specifier: '@durability/lint' }],
  rules: Object.fromEntries(categoryRuleEntries),
};
