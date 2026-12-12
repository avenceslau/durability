import type { RuleContext } from '../ast.ts';
import { registerActiveRule } from '../workflow/active-rules.ts';
import {
  collectWorkflowRegions,
  createWorkflowCollector,
  isUnshadowedGlobal,
  memberCallParts,
} from '../workflow/context.ts';

export const noConsoleOutsideStepRule = {
  meta: {
    type: 'suggestion' as const,
    docs: {
      category: 'workflows',
      description:
        'Warn on console calls outside a Cloudflare Workflow step.do() callback.',
    },
    schema: [],
    messages: {
      consoleOutsideStep:
        'Avoid console.{{method}}() outside a step.do() callback. Top-level workflow code replays on resume and will emit duplicate logs; log inside a step.do() callback instead.',
    },
  },
  create(context: RuleContext<'consoleOutsideStep'>) {
    registerActiveRule(context, 'no-console-outside-step');
    const collector = createWorkflowCollector(context);

    return {
      ...collector.visitors,
      'Program:exit'() {
        const regions = collectWorkflowRegions(context, collector.program);

        if (regions.topLevelWorkflowFunctions.size === 0) {
          return;
        }

        for (const call of collector.program.calls) {
          if (!regions.isInTopLevelWorkflow(call)) {
            continue;
          }

          const parts = memberCallParts(call);

          if (parts && isUnshadowedGlobal(context, parts.object, 'console')) {
            context.report({
              node: call,
              messageId: 'consoleOutsideStep',
              data: { method: parts.property },
            });
          }
        }
      },
    };
  },
};
