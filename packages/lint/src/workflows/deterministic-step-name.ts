import {
  declaredVariableByName,
  resolveVariable,
  unwrapNode,
  type AstNode,
  type RuleContext,
  type ScopeContext,
  type ScopeVariable,
} from '../ast.ts';
import { registerActiveRule } from '../categories.ts';
import {
  collectWorkflowRegions,
  createWorkflowCollector,
  workflowStepCallMethod,
} from './analysis/context.ts';
import { nondeterministicApiLabel } from './analysis/nondeterminism.ts';

const createNondeterminismFinder = (
  context: ScopeContext,
  nondeterministicVars: Map<ScopeVariable, string>,
  stepVariables: Set<ScopeVariable>
) => {
  const firstOf = (
    nodes: (AstNode | null | undefined)[],
    visited: Set<AstNode>
  ): string | undefined => {
    for (const node of nodes) {
      const found = find(node, visited);

      if (found) {
        return found;
      }
    }

    return undefined;
  };

  const find = (
    node: AstNode | null | undefined,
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
      return firstOf(target.expressions ?? [], visited);
    }

    if (target.type === 'TaggedTemplateExpression') {
      return find(target.quasi, visited);
    }

    if (
      target.type === 'BinaryExpression' ||
      target.type === 'LogicalExpression'
    ) {
      return firstOf([target.left, target.right], visited);
    }

    if (target.type === 'ConditionalExpression') {
      const consequent = Array.isArray(target.consequent)
        ? undefined
        : target.consequent;

      return firstOf([target.test, consequent, target.alternate], visited);
    }

    if (
      target.type === 'UnaryExpression' ||
      target.type === 'AwaitExpression'
    ) {
      return find(target.argument, visited);
    }

    if (target.type === 'MemberExpression') {
      return firstOf(
        target.computed ? [target.object, target.property] : [target.object],
        visited
      );
    }

    if (target.type === 'CallExpression' || target.type === 'NewExpression') {
      return firstOf([target.callee, ...(target.arguments ?? [])], visited);
    }

    if (target.type === 'ArrayExpression') {
      return firstOf(target.elements ?? [], visited);
    }

    return undefined;
  };

  return find;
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

        const findNondeterminism = createNondeterminismFinder(
          context,
          nondeterministicVars,
          regions.stepVariables
        );

        const recordIfNondeterministic = (
          variable: ScopeVariable | undefined,
          sourceExpr: AstNode | undefined
        ): boolean => {
          if (!variable || !sourceExpr || nondeterministicVars.has(variable)) {
            return false;
          }

          const foundApi = findNondeterminism(sourceExpr);

          if (!foundApi) {
            return false;
          }

          nondeterministicVars.set(variable, foundApi);

          return true;
        };

        let changed = true;

        while (changed) {
          changed = false;

          for (const declarator of collector.program.declarators) {
            if (
              !regions.isInTopLevelWorkflow(declarator) ||
              declarator.id?.type !== 'Identifier'
            ) {
              continue;
            }

            const variable = declaredVariableByName(
              context,
              declarator,
              declarator.id.name
            );

            if (recordIfNondeterministic(variable, declarator.init)) {
              changed = true;
            }
          }

          for (const assignment of assignments) {
            if (
              !regions.isInTopLevelWorkflow(assignment) ||
              assignment.left?.type !== 'Identifier'
            ) {
              continue;
            }

            const variable = resolveVariable(context, assignment.left);

            if (recordIfNondeterministic(variable, assignment.right)) {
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

          const foundApi = findNondeterminism(nameArg);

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
