import type { RuleContext } from '../ast.ts';
import { registerActiveRule } from '../workflow/active-rules.ts';
import {
  createPromiseWorkflowCollector,
  findUnawaitedWorkflowPromises,
} from '../workflow/promise-analysis.ts';

export const awaitWorkflowStepsRule = {
  meta: {
    type: 'problem' as const,
    docs: {
      category: 'workflows',
      description: 'Require Cloudflare Workflow step promises to be awaited.',
    },
    schema: [],
    messages: {
      unawaitedStep:
        'Workflow step promises must be awaited so steps do not dangle across workflow execution.',
    },
  },
  create(context: RuleContext<'unawaitedStep'>) {
    registerActiveRule(context, 'await-workflow-steps');
    const collector = createPromiseWorkflowCollector(context);

    return {
      ...collector.visitors,
      'Program:exit'() {
        const findings = findUnawaitedWorkflowPromises(
          context,
          collector.collected(),
          'steps-only'
        );

        for (const node of findings.promiseNodes) {
          context.report({ node, messageId: 'unawaitedStep' });
        }
      },
    };
  },
};
