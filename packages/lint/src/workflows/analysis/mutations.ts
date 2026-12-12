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

export const mutatingCollectionMethods = new Set([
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

export const objectStaticMutatingMethods = new Set([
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

export const isEnvBindingAccess = (
  node: AstNode | null | undefined
): boolean => {
  let current = unwrapNode(node);

  while (current?.type === 'MemberExpression') {
    const objectNode = unwrapNode(current.object);

    if (
      objectNode?.type === 'ThisExpression' &&
      propertyName(current.property) === 'env'
    ) {
      return true;
    }

    if (objectNode?.type === 'Identifier' && objectNode.name === 'env') {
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

    for (const property of node.properties ?? []) {
      if (property.type === 'RestElement') {
        children.push(property.argument);
      } else if (property.type === 'Property') {
        children.push(nodeValue(property.value));
      }
    }

    return children;
  }

  return [];
};

export const collectPatternTargets = (
  pattern: AstNode | null | undefined,
  reportNode: AstNode,
  targets: MutationTarget[]
) => {
  const target = unwrapNode(pattern);

  if (!target) {
    return;
  }

  if (target.type === 'Identifier') {
    targets.push({
      isDirectBindingWrite: true,
      reportNode,
      rootNode: target,
    });

    return;
  }

  if (target.type === 'MemberExpression') {
    const root = rootTargetOfMemberChain(target);

    if (root) {
      targets.push({
        isDirectBindingWrite: false,
        reportNode,
        rootNode: root,
      });
    }

    return;
  }

  for (const child of patternChildNodes(target)) {
    collectPatternTargets(child, reportNode, targets);
  }
};

export const mutationTargetsFromCall = (
  context: ScopeContext,
  call: AstNode
): MutationTarget[] => {
  const parts = memberCallParts(call);

  if (!parts) {
    return [];
  }

  if (
    objectStaticMutatingMethods.has(parts.property) &&
    isUnshadowedGlobal(context, parts.object, 'Object')
  ) {
    const root = rootTargetOfMemberChain(call.arguments?.[0]);

    return root
      ? [{ isDirectBindingWrite: false, reportNode: call, rootNode: root }]
      : [];
  }

  if (
    !mutatingCollectionMethods.has(parts.property) ||
    isEnvBindingAccess(parts.object)
  ) {
    return [];
  }

  const root = rootTargetOfMemberChain(parts.object);

  return root
    ? [{ isDirectBindingWrite: false, reportNode: call, rootNode: root }]
    : [];
};

export const targetDisplayName = (rootNode: AstNode): string => {
  if (rootNode.type === 'ThisExpression') {
    return 'this';
  }

  if (rootNode.type === 'Identifier' && rootNode.name) {
    return rootNode.name;
  }

  return 'state';
};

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

const propagateCallAliases = (
  context: ScopeContext,
  call: AstNode,
  isSeedOrAlias: (variable: ScopeVariable | undefined) => boolean,
  aliases: Set<ScopeVariable>
): boolean => {
  const called = referencedFunction(context, call.callee);

  if (!called) {
    return false;
  }

  const args = call.arguments ?? [];
  const params = called.params ?? [];
  let changed = false;

  for (
    let index = 0;
    index < args.length && index < params.length;
    index += 1
  ) {
    const root = rootTargetOfMemberChain(args[index]);

    if (root?.type !== 'Identifier') {
      continue;
    }

    if (!isSeedOrAlias(resolveVariable(context, root))) {
      continue;
    }

    const binding = parameterBindingNode(params[index]);

    if (addPatternBoundVariables(context, called, binding, aliases)) {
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

  const isSeedOrAlias = (variable: ScopeVariable | undefined): boolean =>
    variable !== undefined &&
    (seedVariables.has(variable) || aliases.has(variable));

  let changed = true;

  while (changed) {
    changed = false;

    for (const declarator of program.declarators) {
      if (!declarator.init) {
        continue;
      }

      const root = rootTargetOfMemberChain(declarator.init);

      if (
        root?.type === 'Identifier' &&
        isSeedOrAlias(resolveVariable(context, root)) &&
        addPatternBoundVariables(context, declarator, declarator.id, aliases)
      ) {
        changed = true;
      }
    }

    for (const call of program.calls) {
      if (propagateCallAliases(context, call, isSeedOrAlias, aliases)) {
        changed = true;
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

  const visitors = {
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
  };

  const collectAllTargets = (): MutationTarget[] => {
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
      for (const target of mutationTargetsFromCall(context, call)) {
        targets.push(target);
      }
    }

    return targets;
  };

  return {
    collectAllTargets,
    program: base.program,
    visitors,
  };
};
