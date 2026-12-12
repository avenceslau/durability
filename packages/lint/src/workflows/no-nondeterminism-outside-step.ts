import type { AstNode, RuleContext } from '../ast.ts';
import { isRuleActive, registerActiveRule } from '../workflow/active-rules.ts';
import {
  collectWorkflowRegions,
  createWorkflowCollector,
  isInsideWorkflowStepNameArg,
} from '../workflow/context.ts';
import { nondeterministicApiLabel } from '../workflow/nondeterminism.ts';

export const noNondeterminismOutsideStepRule = {
  meta: {
    type: 'problem' as const,
    docs: {
      category: 'workflows',
      description:
        'Disallow non-deterministic time and randomness APIs outside a Cloudflare Workflow step.do() callback.',
    },
    schema: [],
    messages: {
      nondeterministicOutsideStep:
        'Avoid non-deterministic {{api}} outside a step.do() callback. Workflow code replays on resume; compute time or random values inside step.do() or derive dates from deterministic inputs such as event.timestamp.',
    },
  },
  create(context: RuleContext<'nondeterministicOutsideStep'>) {
    registerActiveRule(context, 'no-nondeterminism-outside-step');
    const collector = createWorkflowCollector(context);
    const newExpressions: AstNode[] = [];

    return {
      ...collector.visitors,
      NewExpression(node: AstNode) {
        newExpressions.push(node);
      },
      'Program:exit'() {
        const regions = collectWorkflowRegions(context, collector.program);

        if (regions.topLevelWorkflowFunctions.size === 0) {
          return;
        }

        const shouldDeferStepNames = isRuleActive(
          context,
          'deterministic-step-name'
        );

        const candidates = [...collector.program.calls, ...newExpressions];

        for (const candidate of candidates) {
          if (!regions.isInTopLevelWorkflow(candidate)) {
            continue;
          }

          const api = nondeterministicApiLabel(context, candidate);

          if (!api) {
            continue;
          }

          if (
            shouldDeferStepNames &&
            isInsideWorkflowStepNameArg(
              context,
              candidate,
              regions.stepVariables
            )
          ) {
            continue;
          }

          context.report({
            node: candidate,
            messageId: 'nondeterministicOutsideStep',
            data: { api },
          });
        }
      },
    };
  },
};
