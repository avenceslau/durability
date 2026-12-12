import {
  declaredVariableByName,
  nodeValue,
  parameterBindingNode,
  propertyName,
  referencedFunction,
  resolveVariable,
  unwrapNode,
  type AstNode,
  type ScopeContext,
  type ScopeVariable,
} from '../ast.ts';
import {
  createWorkflowCollector,
  isUnshadowedGlobal,
  memberCallParts,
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

export type MemberChainRoot = {
  isMemberAccess: boolean;
  root: AstNode | undefined;
};

export const rootTargetOfMemberChain = (
  node: AstNode | null | undefined
): MemberChainRoot => {
  let current = unwrapNode(node);
  let isMemberAccess = false;

  while (current?.type === 'MemberExpression') {
    isMemberAccess = true;
    current = unwrapNode(current.object);
  }

  return { isMemberAccess, root: current };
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
    const { root } = rootTargetOfMemberChain(target);

    if (root) {
      targets.push({
        isDirectBindingWrite: false,
        reportNode,
        rootNode: root,
      });
    }

    return;
  }

  if (target.type === 'AssignmentPattern') {
    collectPatternTargets(target.left, reportNode, targets);

    return;
  }

  if (target.type === 'RestElement') {
    collectPatternTargets(target.argument, reportNode, targets);

    return;
  }

  if (target.type === 'ArrayPattern') {
    for (const element of target.elements ?? []) {
      collectPatternTargets(element, reportNode, targets);
    }

    return;
  }

  if (target.type === 'ObjectPattern') {
    for (const property of target.properties ?? []) {
      if (property.type === 'RestElement') {
        collectPatternTargets(property.argument, reportNode, targets);
      } else if (property.type === 'Property') {
        collectPatternTargets(nodeValue(property.value), reportNode, targets);
      }
    }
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
    const firstArg = unwrapNode(call.arguments?.[0]);
    const { root } = rootTargetOfMemberChain(firstArg);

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

  const { root } = rootTargetOfMemberChain(parts.object);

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

  if (node.type === 'AssignmentPattern') {
    return addPatternBoundVariables(context, owner, node.left, target);
  }

  if (node.type === 'RestElement') {
    return addPatternBoundVariables(context, owner, node.argument, target);
  }

  let changed = false;

  if (node.type === 'ArrayPattern') {
    for (const element of node.elements ?? []) {
      if (addPatternBoundVariables(context, owner, element, target)) {
        changed = true;
      }
    }

    return changed;
  }

  if (node.type === 'ObjectPattern') {
    for (const property of node.properties ?? []) {
      const child =
        property.type === 'RestElement'
          ? property.argument
          : property.type === 'Property'
            ? nodeValue(property.value)
            : undefined;

      if (addPatternBoundVariables(context, owner, child, target)) {
        changed = true;
      }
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
    const { root } = rootTargetOfMemberChain(args[index]);

    if (root?.type !== 'Identifier') {
      continue;
    }

    const sourceVar = resolveVariable(context, root);

    if (!isSeedOrAlias(sourceVar)) {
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

      const { root } = rootTargetOfMemberChain(declarator.init);

      if (root?.type !== 'Identifier') {
        continue;
      }

      const sourceVar = resolveVariable(context, root);

      if (!isSeedOrAlias(sourceVar)) {
        continue;
      }

      if (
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
      const { root } = rootTargetOfMemberChain(deleteExpr.argument);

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
