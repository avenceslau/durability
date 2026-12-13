import { buildCategory } from '../categories.ts';
import { awaitWorkflowStepsRule } from './await-workflow-steps.ts';
import { deterministicStepNameRule } from './deterministic-step-name.ts';
import { noConsoleOutsideStepRule } from './no-console-outside-step.ts';
import { noNestedStepsRule } from './no-nested-steps.ts';
import { noNondeterminismOutsideStepRule } from './no-nondeterminism-outside-step.ts';
import { noStepOuterMutationRule } from './no-step-outer-mutation.ts';
import { noUnsafePromiseRaceRule } from './no-unsafe-promise-race.ts';
import { noWorkflowEventMutationRule } from './no-workflow-event-mutation.ts';

export const workflowsRules = {
  'await-workflow-steps': awaitWorkflowStepsRule,
  'deterministic-step-name': deterministicStepNameRule,
  'no-console-outside-step': noConsoleOutsideStepRule,
  'no-nested-steps': noNestedStepsRule,
  'no-nondeterminism-outside-step': noNondeterminismOutsideStepRule,
  'no-step-outer-mutation': noStepOuterMutationRule,
  'no-unsafe-promise-race': noUnsafePromiseRaceRule,
  'no-workflow-event-mutation': noWorkflowEventMutationRule,
};

export const workflowsCategory = buildCategory(workflowsRules, {
  'no-console-outside-step': 'warn',
});
