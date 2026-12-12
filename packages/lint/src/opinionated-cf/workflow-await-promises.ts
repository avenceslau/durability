import { isAncestor, type RuleContext } from '../ast.ts';
import { isRuleActive, registerActiveRule } from '../workflow/active-rules.ts';
import {
  createPromiseWorkflowCollector,
  findUnawaitedWorkflowPromises,
} from '../workflow/promise-analysis.ts';

type AwaitMessageId = 'unawaitedPromise' | 'unawaitedForEach';

export const workflowAwaitPromisesRule = {
  meta: {
    type: 'suggestion' as const,
    docs: {
      category: 'opinionated-cf',
      description:
        'Require promises in Cloudflare Workflow code to be awaited.',
    },
    schema: [],
    messages: {
      unawaitedPromise:
        'Promises in a Cloudflare Workflow should be awaited so work does not outlive the step or workflow run.',
      unawaitedForEach:
        'Array.prototype.forEach() does not await async callbacks; use a for...of loop or await Promise.all(items.map(...)) in a Cloudflare Workflow.',
    },
  },
  create(context: RuleContext<AwaitMessageId>) {
    registerActiveRule(context, 'workflow-await-promises');
    const collector = createPromiseWorkflowCollector(context);

    return {
      ...collector.visitors,
      'Program:exit'() {
        const collected = collector.collected();

        const findings = findUnawaitedWorkflowPromises(
          context,
          collected,
          'all'
        );

        const stepOnlyNodes = isRuleActive(context, 'await-workflow-steps')
          ? findUnawaitedWorkflowPromises(context, collected, 'steps-only')
              .promiseNodes
          : [];

        const stepNodeSet = new Set(stepOnlyNodes);

        for (const node of findings.promiseNodes) {
          const isCoveredByStepRule =
            stepNodeSet.has(node) ||
            stepOnlyNodes.some(
              (stepNode) =>
                isAncestor(stepNode, node) || isAncestor(node, stepNode)
            );

          if (!isCoveredByStepRule) {
            context.report({ node, messageId: 'unawaitedPromise' });
          }
        }

        for (const node of findings.forEachCalls) {
          context.report({ node, messageId: 'unawaitedForEach' });
        }
      },
    };
  },
};
