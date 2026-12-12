import {
  isNumberLiteral,
  nodeValue,
  propertyName,
  resolveLocalValue,
  unwrapNode,
  type AstNode,
  type RuleContext,
  type ScopeContext,
} from '../ast.ts';
import {
  collectWorkflowStepVariables,
  createWorkflowCollector,
  workflowStepCallMethod,
} from '../workflow/context.ts';

type ZeroRetriesMessageId = 'zeroRetries';

const STEP_DO_WITH_OPTIONS_ARG_COUNT = 3;

const extractObjectProperties = (
  context: ScopeContext,
  objectNode: AstNode,
  seen = new Set<AstNode>()
): Map<string, AstNode> => {
  const properties = new Map<string, AstNode>();

  if (seen.has(objectNode)) {
    return properties;
  }

  seen.add(objectNode);

  for (const property of objectNode.properties ?? []) {
    if (property.type === 'SpreadElement') {
      const spreadValue = resolveLocalValue(context, property.argument);

      if (spreadValue?.type !== 'ObjectExpression') {
        continue;
      }

      for (const [key, nestedNode] of extractObjectProperties(
        context,
        spreadValue,
        seen
      )) {
        properties.set(key, nestedNode);
      }

      continue;
    }

    if (property.type !== 'Property') {
      continue;
    }

    const key = property.computed ? undefined : propertyName(property.key);
    const propertyNode = nodeValue(property.value);

    if (key !== undefined && propertyNode) {
      properties.set(key, propertyNode);
    }
  }

  return properties;
};

const staticNumberValue = (node: AstNode | undefined): number | undefined => {
  if (!node) {
    return undefined;
  }

  if (isNumberLiteral(node)) {
    return node.value;
  }

  if (
    node.type === 'UnaryExpression' &&
    (node.operator === '-' || node.operator === '+')
  ) {
    const inner = staticNumberValue(unwrapNode(node.argument));

    return inner === undefined
      ? undefined
      : node.operator === '-'
        ? -inner
        : inner;
  }

  return undefined;
};

const checkStepDoRetries = (
  context: RuleContext<ZeroRetriesMessageId>,
  call: AstNode
) => {
  const args = call.arguments ?? [];

  if (args.length < STEP_DO_WITH_OPTIONS_ARG_COUNT) {
    return;
  }

  const optionsNode = resolveLocalValue(context, args[1]);

  if (optionsNode?.type !== 'ObjectExpression') {
    return;
  }

  const retriesProperty = extractObjectProperties(context, optionsNode).get(
    'retries'
  );

  if (!retriesProperty) {
    return;
  }

  const retriesObject = resolveLocalValue(context, retriesProperty);

  if (retriesObject?.type !== 'ObjectExpression') {
    return;
  }

  const limitNode = extractObjectProperties(context, retriesObject).get(
    'limit'
  );

  if (!limitNode) {
    return;
  }

  const numericLimit = staticNumberValue(resolveLocalValue(context, limitNode));

  if (numericLimit !== undefined && numericLimit === 0) {
    context.report({
      node: limitNode,
      messageId: 'zeroRetries',
    });
  }
};

export const noZeroRetriesRule = {
  meta: {
    type: 'suggestion' as const,
    docs: {
      category: 'opinionated-cf',
      description:
        'Disallow disabling retries with retries.limit: 0 on Cloudflare Workflow step.do() calls.',
    },
    schema: [],
    messages: {
      zeroRetries:
        'Workflow step.do() disables retries with retries.limit: 0. Use a positive retry limit or omit retries to keep default retry behavior.',
    },
  },
  create(context: RuleContext<ZeroRetriesMessageId>) {
    const collector = createWorkflowCollector(context);

    return {
      ...collector.visitors,
      'Program:exit'() {
        const stepVariables = collectWorkflowStepVariables(
          context,
          collector.program
        );

        if (stepVariables.size === 0) {
          return;
        }

        for (const call of collector.program.calls) {
          if (workflowStepCallMethod(context, call, stepVariables) === 'do') {
            checkStepDoRetries(context, call);
          }
        }
      },
    };
  },
};
