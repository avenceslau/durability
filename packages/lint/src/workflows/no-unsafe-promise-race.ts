import type { RuleContext } from '../ast.ts';
import { registerActiveRule } from '../workflow/active-rules.ts';
import {
  collectWorkflowRegions,
  createWorkflowCollector,
  isUnshadowedGlobal,
  memberCallParts,
} from '../workflow/context.ts';

const unsafeRaceMethods = new Set(['any', 'race']);

export const noUnsafePromiseRaceRule = {
  meta: {
    type: 'problem' as const,
    docs: {
      category: 'workflows',
      description:
        'Disallow Promise.race() and Promise.any() outside a Cloudflare Workflow step.do() callback.',
    },
    schema: [],
    messages: {
      unsafePromiseRace:
        'Avoid Promise.{{method}}() outside a step.do() callback. Racing promises at the workflow level is non-deterministic across replays; move Promise.{{method}}() inside a step.do() callback or await steps with Promise.all().',
    },
  },
  create(context: RuleContext<'unsafePromiseRace'>) {
    registerActiveRule(context, 'no-unsafe-promise-race');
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

          if (
            parts &&
            unsafeRaceMethods.has(parts.property) &&
            isUnshadowedGlobal(context, parts.object, 'Promise')
          ) {
            context.report({
              node: call,
              messageId: 'unsafePromiseRace',
              data: { method: parts.property },
            });
          }
        }
      },
    };
  },
};
