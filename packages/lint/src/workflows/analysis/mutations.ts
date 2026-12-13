import {
  declaredVariableByName,
  isUnshadowedGlobal,
  memberCallParts,
  nodeValue,
  parameterBindingNode,
  propertyName,
  referencedFunction,
  resolveVariable,
  unwrapNode,
  type AstNode,
  type ScopeContext,
  type ScopeVariable,
} from '../../ast.ts';
import {
  createWorkflowCollector,
  type WorkflowProgramIndex,
} from './context.ts';

const mutatingMethods = new Set([
  'add',
  'clear',
  'copyWithin',
  'delete',
  'fill',
  'pop',
  'push',
  'reverse',
  'set',
  'shift',
  'sort',
  'splice',
  'unshift',
]);

const objectMutatingMethods = new Set([
  'assign',
  'defineProperties',
  'defineProperty',
  'setPrototypeOf',
]);

export type MutationTarget = {
  isDirectBindingWrite: boolean;
  reportNode: AstNode;
  rootNode: AstNode;
};

export const rootTargetOfMemberChain = (
  node: AstNode | null | undefined
): AstNode | undefined => {
  let current = unwrapNode(node);

  while (current?.type === 'MemberExpression') {
    current = unwrapNode(current.object);
  }

  return current;
};

const isEnvBindingAccess = (node: AstNode | null | undefined): boolean => {
  let current = unwrapNode(node);

  while (current?.type === 'MemberExpression') {
    const objectNode = unwrapNode(current.object);

    if (
      (objectNode?.type === 'ThisExpression' &&
        propertyName(current.property) === 'env') ||
      (objectNode?.type === 'Identifier' && objectNode.name === 'env')
    ) {
      return true;
    }

    current = objectNode;
  }

  return false;
};

const patternChildNodes = (node: AstNode): (AstNode | null | undefined)[] => {
  if (node.type === 'AssignmentPattern') {
    return [node.left];
  }

  if (node.type === 'RestElement') {
    return [node.argument];
  }

  if (node.type === 'ArrayPattern') {
    return node.elements ?? [];
  }

  if (node.type === 'ObjectPattern') {
    const children: (AstNode | undefined)[] = [];

    for (const prop of node.properties ?? []) {
      children.push(
        prop.type === 'RestElement'
          ? prop.argument
          : prop.type === 'Property'
            ? nodeValue(prop.value)
            : undefined
      );
    }

    return children;
  }

  return [];
};

const collectPatternTargets = (
  pattern: AstNode | null | undefined,
  reportNode: AstNode,
  targets: MutationTarget[]
) => {
  const target = unwrapNode(pattern);

  if (!target) {
    return;
  }

  if (target.type === 'Identifier') {
    targets.push({ isDirectBindingWrite: true, reportNode, rootNode: target });

    return;
  }

  if (target.type === 'MemberExpression') {
    const root = rootTargetOfMemberChain(target);

    if (root) {
      targets.push({ isDirectBindingWrite: false, reportNode, rootNode: root });
    }

    return;
  }

  for (const child of patternChildNodes(target)) {
    collectPatternTargets(child, reportNode, targets);
  }
};

export const targetDisplayName = (rootNode: AstNode): string =>
  rootNode.type === 'ThisExpression'
    ? 'this'
    : rootNode.type === 'Identifier' && rootNode.name
      ? rootNode.name
      : 'state';

const addPatternBoundVariables = (
  context: ScopeContext,
  owner: AstNode,
  pattern: AstNode | null | undefined,
  target: Set<ScopeVariable>
): boolean => {
  const node = unwrapNode(pattern);

  if (!node) {
    return false;
  }

  if (node.type === 'Identifier') {
    const variable = declaredVariableByName(context, owner, node.name);

    if (!variable || target.has(variable)) {
      return false;
    }

    target.add(variable);

    return true;
  }

  let changed = false;

  for (const child of patternChildNodes(node)) {
    if (addPatternBoundVariables(context, owner, child, target)) {
      changed = true;
    }
  }

  return changed;
};

export const collectDerivedAliases = (
  context: ScopeContext,
  program: WorkflowProgramIndex,
  seedVariables: Set<ScopeVariable>
): Set<ScopeVariable> => {
  const aliases = new Set<ScopeVariable>();

  const isTracked = (v: ScopeVariable | undefined): boolean =>
    v !== undefined && (seedVariables.has(v) || aliases.has(v));

  let changed = true;

  while (changed) {
    changed = false;

    for (const d of program.declarators) {
      const root = d.init ? rootTargetOfMemberChain(d.init) : undefined;

      if (
        root?.type === 'Identifier' &&
        isTracked(resolveVariable(context, root)) &&
        addPatternBoundVariables(context, d, d.id, aliases)
      ) {
        changed = true;
      }
    }

    for (const call of program.calls) {
      const called = referencedFunction(context, call.callee);

      if (!called) {
        continue;
      }

      const args = call.arguments ?? [];
      const params = called.params ?? [];

      for (let i = 0; i < args.length && i < params.length; i += 1) {
        const root = rootTargetOfMemberChain(args[i]);

        if (
          root?.type === 'Identifier' &&
          isTracked(resolveVariable(context, root)) &&
          addPatternBoundVariables(
            context,
            called,
            parameterBindingNode(params[i]),
            aliases
          )
        ) {
          changed = true;
        }
      }
    }
  }

  return aliases;
};

export const createMutationCollector = (context: ScopeContext) => {
  const base = createWorkflowCollector(context);
  const assignments: AstNode[] = [];
  const updates: AstNode[] = [];
  const deletes: AstNode[] = [];

  return {
    program: base.program,
    visitors: {
      ...base.visitors,
      AssignmentExpression(node: AstNode) {
        assignments.push(node);
      },
      UpdateExpression(node: AstNode) {
        updates.push(node);
      },
      UnaryExpression(node: AstNode) {
        if (node.operator === 'delete') {
          deletes.push(node);
        }
      },
    },
    collectAllTargets(): MutationTarget[] {
      const targets: MutationTarget[] = [];

      for (const assignment of assignments) {
        collectPatternTargets(assignment.left, assignment, targets);
      }

      for (const update of updates) {
        collectPatternTargets(update.argument, update, targets);
      }

      for (const deleteExpr of deletes) {
        const root = rootTargetOfMemberChain(deleteExpr.argument);

        if (root) {
          targets.push({
            isDirectBindingWrite: false,
            reportNode: deleteExpr,
            rootNode: root,
          });
        }
      }

      for (const call of base.program.calls) {
        const parts = memberCallParts(call);

        if (!parts) {
          continue;
        }

        const targetExpr =
          objectMutatingMethods.has(parts.property) &&
          isUnshadowedGlobal(context, parts.object, 'Object')
            ? call.arguments?.[0]
            : mutatingMethods.has(parts.property) &&
                !isEnvBindingAccess(parts.object)
              ? parts.object
              : undefined;

        const root = rootTargetOfMemberChain(targetExpr);

        if (root) {
          targets.push({
            isDirectBindingWrite: false,
            reportNode: call,
            rootNode: root,
          });
        }
      }

      return targets;
    },
  };
};
