import type { RuleContext } from '../ast.ts';
import { registerActiveRule } from '../workflow/active-rules.ts';
import {
  collectWorkflowRegions,
  createWorkflowCollector,
  workflowStepCallMethod,
} from '../workflow/context.ts';

export const noNestedStepsRule = {
  meta: {
    type: 'problem' as const,
    docs: {
      category: 'workflows',
      description:
        'Disallow calling workflow step APIs inside a step.do() callback.',
    },
    schema: [],
    messages: {
      nestedStep:
        'Do not call step.{{method}}() inside a step.do() callback. Workflow steps cannot be nested; run steps sequentially or in parallel at the top level of run().',
    },
  },
  create(context: RuleContext<'nestedStep'>) {
    registerActiveRule(context, 'no-nested-steps');
    const collector = createWorkflowCollector(context);

    return {
      ...collector.visitors,
      'Program:exit'() {
        const regions = collectWorkflowRegions(context, collector.program);

        if (regions.stepDoCallbacks.size === 0) {
          return;
        }

        for (const call of collector.program.calls) {
          const method = workflowStepCallMethod(
            context,
            call,
            regions.stepVariables
          );

          if (method && regions.isInsideStepDo(call)) {
            context.report({
              node: call,
              messageId: 'nestedStep',
              data: { method },
            });
          }
        }
      },
    };
  },
};
