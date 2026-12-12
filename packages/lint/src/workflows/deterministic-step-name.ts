import {
  declaredVariableByName,
  resolveVariable,
  unwrapNode,
  type AstNode,
  type RuleContext,
  type ScopeContext,
  type ScopeVariable,
} from '../ast.ts';
import { registerActiveRule } from '../workflow/active-rules.ts';
import {
  collectWorkflowRegions,
  createWorkflowCollector,
  workflowStepCallMethod,
} from '../workflow/context.ts';
import { nondeterministicApiLabel } from '../workflow/nondeterminism.ts';

const findFirstNondeterminism = (
  context: ScopeContext,
  nodes: (AstNode | null | undefined)[],
  nondeterministicVars: Map<ScopeVariable, string>,
  stepVariables: Set<ScopeVariable>,
  visited: Set<AstNode>
): string | undefined => {
  for (const node of nodes) {
    const found = findNondeterminismInExpression(
      context,
      node,
      nondeterministicVars,
      stepVariables,
      visited
    );

    if (found) {
      return found;
    }
  }

  return undefined;
};

const findNondeterminismInExpression = (
  context: ScopeContext,
  node: AstNode | null | undefined,
  nondeterministicVars: Map<ScopeVariable, string>,
  stepVariables: Set<ScopeVariable>,
  visited = new Set<AstNode>()
): string | undefined => {
  const target = unwrapNode(node);

  if (!target || visited.has(target)) {
    return undefined;
  }

  visited.add(target);

  // An awaited or returned workflow step produces a memoized value, not raw nondeterminism.
  if (
    target.type === 'CallExpression' &&
    workflowStepCallMethod(context, target, stepVariables) !== undefined
  ) {
    return undefined;
  }

  const directApi = nondeterministicApiLabel(context, target);

  if (directApi) {
    return directApi;
  }

  if (target.type === 'Identifier') {
    const variable = resolveVariable(context, target);

    return variable ? nondeterministicVars.get(variable) : undefined;
  }

  if (target.type === 'TemplateLiteral') {
    return findFirstNondeterminism(
      context,
      target.expressions ?? [],
      nondeterministicVars,
      stepVariables,
      visited
    );
  }

  if (target.type === 'TaggedTemplateExpression') {
    return findNondeterminismInExpression(
      context,
      target.quasi,
      nondeterministicVars,
      stepVariables,
      visited
    );
  }

  if (
    target.type === 'BinaryExpression' ||
    target.type === 'LogicalExpression'
  ) {
    return findFirstNondeterminism(
      context,
      [target.left, target.right],
      nondeterministicVars,
      stepVariables,
      visited
    );
  }

  if (target.type === 'ConditionalExpression') {
    const consequent = Array.isArray(target.consequent)
      ? undefined
      : target.consequent;

    return findFirstNondeterminism(
      context,
      [target.test, consequent, target.alternate],
      nondeterministicVars,
      stepVariables,
      visited
    );
  }

  if (target.type === 'UnaryExpression' || target.type === 'AwaitExpression') {
    return findNondeterminismInExpression(
      context,
      target.argument,
      nondeterministicVars,
      stepVariables,
      visited
    );
  }

  if (target.type === 'MemberExpression') {
    const children = target.computed
      ? [target.object, target.property]
      : [target.object];

    return findFirstNondeterminism(
      context,
      children,
      nondeterministicVars,
      stepVariables,
      visited
    );
  }

  if (target.type === 'CallExpression' || target.type === 'NewExpression') {
    return findFirstNondeterminism(
      context,
      [target.callee, ...(target.arguments ?? [])],
      nondeterministicVars,
      stepVariables,
      visited
    );
  }

  if (target.type === 'ArrayExpression') {
    return findFirstNondeterminism(
      context,
      target.elements ?? [],
      nondeterministicVars,
      stepVariables,
      visited
    );
  }

  return undefined;
};

export const deterministicStepNameRule = {
  meta: {
    type: 'problem' as const,
    docs: {
      category: 'workflows',
      description:
        'Require Cloudflare Workflow step names to be deterministic across replays.',
    },
    schema: [],
    messages: {
      nondeterministicStepName:
        'Workflow step names must be deterministic across replays; avoid {{api}} in the name passed to step.{{method}}().',
    },
  },
  create(context: RuleContext<'nondeterministicStepName'>) {
    registerActiveRule(context, 'deterministic-step-name');
    const collector = createWorkflowCollector(context);
    const assignments: AstNode[] = [];

    return {
      ...collector.visitors,
      AssignmentExpression(node: AstNode) {
        assignments.push(node);
      },
      'Program:exit'() {
        const regions = collectWorkflowRegions(context, collector.program);

        if (regions.stepVariables.size === 0) {
          return;
        }

        const nondeterministicVars = new Map<ScopeVariable, string>();
        let changed = true;

        while (changed) {
          changed = false;

          for (const declarator of collector.program.declarators) {
            if (
              !regions.isInTopLevelWorkflow(declarator) ||
              declarator.id?.type !== 'Identifier' ||
              !declarator.init
            ) {
              continue;
            }

            const variable = declaredVariableByName(
              context,
              declarator,
              declarator.id.name
            );

            if (!variable || nondeterministicVars.has(variable)) {
              continue;
            }

            const foundApi = findNondeterminismInExpression(
              context,
              declarator.init,
              nondeterministicVars,
              regions.stepVariables
            );

            if (foundApi) {
              nondeterministicVars.set(variable, foundApi);
              changed = true;
            }
          }

          for (const assignment of assignments) {
            if (
              !regions.isInTopLevelWorkflow(assignment) ||
              assignment.left?.type !== 'Identifier' ||
              !assignment.right
            ) {
              continue;
            }

            const variable = resolveVariable(context, assignment.left);

            if (!variable || nondeterministicVars.has(variable)) {
              continue;
            }

            const foundApi = findNondeterminismInExpression(
              context,
              assignment.right,
              nondeterministicVars,
              regions.stepVariables
            );

            if (foundApi) {
              nondeterministicVars.set(variable, foundApi);
              changed = true;
            }
          }
        }

        for (const call of collector.program.calls) {
          const method = workflowStepCallMethod(
            context,
            call,
            regions.stepVariables
          );

          const nameArg = call.arguments?.[0];

          if (!method || !nameArg) {
            continue;
          }

          const foundApi = findNondeterminismInExpression(
            context,
            nameArg,
            nondeterministicVars,
            regions.stepVariables
          );

          if (foundApi) {
            context.report({
              node: nameArg,
              messageId: 'nondeterministicStepName',
              data: { api: foundApi, method },
            });
          }
        }
      },
    };
  },
};
