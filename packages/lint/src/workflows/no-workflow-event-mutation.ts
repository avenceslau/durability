import { resolveVariable, type RuleContext } from '../ast.ts';
import { registerActiveRule } from '../workflow/active-rules.ts';
import { collectWorkflowRegions } from '../workflow/context.ts';
import {
  collectDerivedAliases,
  createMutationCollector,
  targetDisplayName,
} from '../workflow/mutations.ts';

export const noWorkflowEventMutationRule = {
  meta: {
    type: 'problem' as const,
    docs: {
      category: 'workflows',
      description:
        'Disallow mutating the Cloudflare Workflow event object or its payload.',
    },
    schema: [],
    messages: {
      eventMutation:
        'Do not mutate the workflow event or its payload ({{name}}). Clone the data (for example with object/array spread or structuredClone) before modifying it.',
    },
  },
  create(context: RuleContext<'eventMutation'>) {
    registerActiveRule(context, 'no-workflow-event-mutation');
    const collector = createMutationCollector(context);

    return {
      ...collector.visitors,
      'Program:exit'() {
        const regions = collectWorkflowRegions(context, collector.program);

        if (regions.eventVariables.size === 0) {
          return;
        }

        const eventAliases = collectDerivedAliases(
          context,
          collector.program,
          regions.eventVariables
        );

        const reportedNodes = new Set<object>();

        for (const target of collector.collectAllTargets()) {
          if (
            target.rootNode.type !== 'Identifier' ||
            reportedNodes.has(target.reportNode)
          ) {
            continue;
          }

          const variable = resolveVariable(context, target.rootNode);

          if (!variable) {
            continue;
          }

          const isDirectEvent = regions.eventVariables.has(variable);

          const isAliasedPayloadWrite =
            !target.isDirectBindingWrite && eventAliases.has(variable);

          if (isDirectEvent || isAliasedPayloadWrite) {
            reportedNodes.add(target.reportNode);
            context.report({
              node: target.reportNode,
              messageId: 'eventMutation',
              data: { name: targetDisplayName(target.rootNode) },
            });
          }
        }
      },
    };
  },
};
