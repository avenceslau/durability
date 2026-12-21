import {
  declaredVariableByName,
  enclosingFunction,
  functionTypes,
  isAncestor,
  isUnshadowedGlobal,
  memberCallParts,
  parameterBindingNode,
  propertyName,
  referencedFunction,
  resolveVariable,
  typeNameMatches,
  unwrapNode,
  unwrappedParent,
  type AstNode,
  type ScopeContext,
  type ScopeVariable,
} from '../../ast.ts';
import { isRuleActive } from '../../categories.ts';
import {
  collectWorkflowRegions,
  createWorkflowCollector,
  workflowStepCallMethod,
  type WorkflowProgramIndex,
} from './context.ts';

export type PromiseAnalysisMode = 'all' | 'steps-only';

export type CollectedPromiseAst = WorkflowProgramIndex & {
  assignments: AstNode[];
  forOfStatements: AstNode[];
  importExpressions: AstNode[];
  newExpressions: AstNode[];
  returnStatementsByFunction: Map<AstNode, AstNode[]>;
};

export type UnawaitedPromiseFindings = {
  forEachCalls: AstNode[];
  promiseNodes: AstNode[];
};

const combinatorMethods = new Set(['all', 'allSettled', 'any', 'race']);

const staticPromiseMethods = new Set([
  'all',
  'allSettled',
  'any',
  'race',
  'reject',
  'resolve',
  'try',
]);

const chainMethods = new Set(['catch', 'finally', 'then']);
const appendMethods = new Set(['push', 'unshift']);

const findingsCache = new WeakMap<
  AstNode,
  Map<PromiseAnalysisMode, UnawaitedPromiseFindings>
>();

export const createPromiseWorkflowCollector = (context: ScopeContext) => {
  const base = createWorkflowCollector(context);
  const assignments: AstNode[] = [];
  const forOfStatements: AstNode[] = [];
  const importExpressions: AstNode[] = [];
  const newExpressions: AstNode[] = [];
  const returnStatementsByFunction = new Map<AstNode, AstNode[]>();

  return {
    collected: (): CollectedPromiseAst => ({
      ...base.program,
      assignments,
      forOfStatements,
      importExpressions,
      newExpressions,
      returnStatementsByFunction,
    }),
    visitors: {
      ...base.visitors,
      NewExpression(node: AstNode) {
        newExpressions.push(node);
      },
      ImportExpression(node: AstNode) {
        importExpressions.push(node);
      },
      AssignmentExpression(node: AstNode) {
        assignments.push(node);
      },
      ForOfStatement(node: AstNode) {
        forOfStatements.push(node);
      },
      ReturnStatement(node: AstNode) {
        const owner = enclosingFunction(node);

        if (!owner) {
          return;
        }

        const statements = returnStatementsByFunction.get(owner) ?? [];
        statements.push(node);
        returnStatementsByFunction.set(owner, statements);
      },
    },
  };
};

const isPromiseMethod = (
  context: ScopeContext,
  node: AstNode | null | undefined,
  methods: Set<string>
): boolean => {
  const parts = memberCallParts(node);

  return (
    parts !== undefined &&
    methods.has(parts.property) &&
    isUnshadowedGlobal(context, parts.object, 'Promise')
  );
};

const isCryptoSubtleCall = (
  context: ScopeContext,
  node: AstNode | null | undefined
): boolean => {
  const subtle = memberCallParts(node)?.object;

  return (
    subtle?.type === 'MemberExpression' &&
    !subtle.computed &&
    propertyName(subtle.property) === 'subtle' &&
    isUnshadowedGlobal(context, subtle.object, 'crypto')
  );
};

const unwrapType = (node: AstNode | null | undefined): AstNode | null =>
  node?.type === 'TSTypeAnnotation'
    ? (node.typeAnnotation ?? null)
    : (node ?? null);

const isPromiseType = (
  context: ScopeContext,
  node: AstNode | null | undefined
): boolean => typeNameMatches(context, node, 'Promise', false);

const isPromiseArrayType = (
  context: ScopeContext,
  node: AstNode | null | undefined
): boolean => {
  const inner = unwrapType(node);

  if (inner?.type === 'TSArrayType') {
    return isPromiseType(context, inner.elementType);
  }

  return (
    inner?.type === 'TSTypeReference' &&
    inner.typeName?.type === 'Identifier' &&
    (inner.typeName.name === 'Array' ||
      inner.typeName.name === 'ReadonlyArray') &&
    isPromiseType(context, inner.typeArguments?.params?.[0])
  );
};

const addUnique = (
  index: Map<ScopeVariable, AstNode[]>,
  variable: ScopeVariable,
  node: AstNode
): boolean => {
  const list = index.get(variable) ?? [];

  if (list.includes(node)) {
    return false;
  }

  list.push(node);
  index.set(variable, list);

  return true;
};

const isChainedObject = (child: AstNode, parent: AstNode): boolean =>
  parent.type === 'MemberExpression' &&
  parent.object === child &&
  !parent.computed &&
  chainMethods.has(propertyName(parent.property) ?? '') &&
  parent.parent?.type === 'CallExpression' &&
  parent.parent.callee === parent;

const computeFindings = (
  context: ScopeContext,
  collected: CollectedPromiseAst,
  mode: PromiseAnalysisMode
): UnawaitedPromiseFindings => {
  const regions = collectWorkflowRegions(context, collected);

  if (regions.workflowFunctions.size === 0) {
    return { forEachCalls: [], promiseNodes: [] };
  }

  const isStepsOnly = mode === 'steps-only';
  const skipNestedSteps = isRuleActive(context, 'no-nested-steps');
  const promiseVars = new Map<ScopeVariable, AstNode[]>();
  const arrayVars = new Map<ScopeVariable, AstNode[]>();
  const forOfParent = new Map<ScopeVariable, ScopeVariable>();
  const executorCallbacks = new Set<ScopeVariable>();

  for (const expr of collected.newExpressions) {
    if (!isUnshadowedGlobal(context, expr.callee, 'Promise')) {
      continue;
    }

    const executor = unwrapNode(expr.arguments?.[0]);

    if (!executor || !functionTypes.has(executor.type)) {
      continue;
    }

    for (const param of (executor.params ?? []).slice(0, 2)) {
      const binding = parameterBindingNode(param);

      const variable =
        binding?.type === 'Identifier'
          ? declaredVariableByName(context, executor, binding.name)
          : undefined;

      if (variable) {
        executorCallbacks.add(variable);
      }
    }
  }

  const declaratorBindings: {
    declarator: AstNode;
    init: AstNode;
    variable: ScopeVariable;
  }[] = [];

  for (const declarator of collected.declarators) {
    if (
      !regions.isInWorkflow(declarator) ||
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

    if (variable) {
      declaratorBindings.push({ declarator, init: declarator.init, variable });
    }
  }

  if (!isStepsOnly) {
    for (const { declarator, init, variable } of declaratorBindings) {
      const annotation = declarator.id?.typeAnnotation;

      if (isPromiseType(context, annotation)) {
        addUnique(promiseVars, variable, init);
      } else if (isPromiseArrayType(context, annotation)) {
        const unwrapped = unwrapNode(init);

        if (
          unwrapped?.type === 'ArrayExpression' &&
          (unwrapped.elements?.length ?? 0) === 0
        ) {
          arrayVars.set(variable, arrayVars.get(variable) ?? []);
        } else {
          addUnique(arrayVars, variable, init);
        }
      }
    }
  }

  const isStepCall = (node: AstNode): boolean =>
    node.type === 'CallExpression' &&
    workflowStepCallMethod(context, node, regions.stepVariables) !== undefined;

  const fnReturnsPromise = (
    fn: AstNode | undefined,
    visited = new Set<AstNode>()
  ): boolean => {
    if (!fn || !functionTypes.has(fn.type) || visited.has(fn)) {
      return false;
    }

    if (!isStepsOnly && (fn.async || isPromiseType(context, fn.returnType))) {
      return true;
    }

    visited.add(fn);

    if (
      fn.type === 'ArrowFunctionExpression' &&
      fn.body &&
      !Array.isArray(fn.body) &&
      fn.body.type !== 'BlockStatement'
    ) {
      return isPromiseExpr(fn.body, visited);
    }

    const returns = (collected.returnStatementsByFunction.get(fn) ?? []).filter(
      (s) => s.argument !== null && s.argument !== undefined
    );

    return (
      returns.length > 0 &&
      returns.every((s) => isPromiseExpr(s.argument, visited))
    );
  };

  const callsCallback = (
    node: AstNode,
    method: 'map' | 'forEach',
    visited = new Set<AstNode>()
  ): boolean => {
    if (memberCallParts(node)?.property !== method) {
      return false;
    }

    const arg = unwrapNode(node.arguments?.[0]);

    const cb =
      arg && functionTypes.has(arg.type)
        ? arg
        : referencedFunction(context, arg);

    return fnReturnsPromise(cb, visited);
  };

  const isPromiseExpr = (
    node: AstNode | null | undefined,
    visited = new Set<AstNode>()
  ): boolean => {
    const target = unwrapNode(node);

    if (!target || visited.has(target)) {
      return false;
    }

    visited.add(target);

    if (!isStepsOnly) {
      if (target.type === 'ImportExpression') {
        return true;
      }

      if (target.type === 'NewExpression') {
        return isUnshadowedGlobal(context, target.callee, 'Promise');
      }
    }

    if (target.type === 'CallExpression') {
      if (isStepCall(target)) {
        return !(skipNestedSteps && regions.isInsideStepDo(target));
      }

      if (isPromiseMethod(context, target, combinatorMethods)) {
        return isStepsOnly
          ? isPromiseArrayExpr(target.arguments?.[0], visited)
          : true;
      }

      const parts = memberCallParts(target);

      if (parts && chainMethods.has(parts.property)) {
        return isStepsOnly ? isPromiseExpr(parts.object, visited) : true;
      }

      if (
        !isStepsOnly &&
        (isPromiseMethod(context, target, staticPromiseMethods) ||
          isCryptoSubtleCall(context, target) ||
          isUnshadowedGlobal(context, target.callee, 'fetch'))
      ) {
        return true;
      }

      const callee = unwrapNode(target.callee);

      if (callee && functionTypes.has(callee.type)) {
        return fnReturnsPromise(callee, visited);
      }

      const called = referencedFunction(context, callee);

      if (called && fnReturnsPromise(called, visited)) {
        return true;
      }

      if (!isStepsOnly && callee?.type === 'Identifier') {
        const defNode = resolveVariable(context, callee)?.defs[0]?.node;

        const typedId =
          defNode?.type === 'VariableDeclarator'
            ? defNode.id
            : parameterBindingNode(defNode);

        const fnType = unwrapType(typedId?.typeAnnotation);

        return (
          fnType?.type === 'TSFunctionType' &&
          isPromiseType(context, fnType.returnType)
        );
      }

      return false;
    }

    if (target.type === 'Identifier') {
      const variable = resolveVariable(context, target);

      return variable !== undefined && promiseVars.has(variable);
    }

    if (target.type === 'ConditionalExpression') {
      const cons = Array.isArray(target.consequent)
        ? undefined
        : target.consequent;

      return (
        isPromiseExpr(cons, visited) || isPromiseExpr(target.alternate, visited)
      );
    }

    if (target.type === 'LogicalExpression') {
      return (
        isPromiseExpr(target.left, visited) ||
        isPromiseExpr(target.right, visited)
      );
    }

    return false;
  };

  const isPromiseArrayExpr = (
    node: AstNode | null | undefined,
    visited = new Set<AstNode>()
  ): boolean => {
    const target = unwrapNode(node);

    if (!target || visited.has(target)) {
      return false;
    }

    visited.add(target);

    if (target.type === 'ArrayExpression') {
      return (target.elements ?? []).some(
        (el) =>
          el !== null &&
          (el.type === 'SpreadElement'
            ? isPromiseArrayExpr(el.argument, visited)
            : isPromiseExpr(el, visited))
      );
    }

    if (target.type === 'CallExpression') {
      return callsCallback(target, 'map', visited);
    }

    if (target.type === 'Identifier') {
      const variable = resolveVariable(context, target);

      return variable !== undefined && arrayVars.has(variable);
    }

    return false;
  };

  const trackAssigned = (variable: ScopeVariable, expr: AstNode): boolean =>
    isPromiseExpr(expr)
      ? addUnique(promiseVars, variable, expr)
      : isPromiseArrayExpr(expr)
        ? addUnique(arrayVars, variable, expr)
        : false;

  let trackedChanged = true;

  while (trackedChanged) {
    trackedChanged = false;

    for (const { init, variable } of declaratorBindings) {
      if (trackAssigned(variable, init)) {
        trackedChanged = true;
      }
    }

    for (const assignment of collected.assignments) {
      if (
        !regions.isInWorkflow(assignment) ||
        assignment.operator !== '=' ||
        assignment.left?.type !== 'Identifier' ||
        !assignment.right
      ) {
        continue;
      }

      const variable = resolveVariable(context, assignment.left);

      if (variable && trackAssigned(variable, assignment.right)) {
        trackedChanged = true;
      }
    }

    for (const call of collected.calls) {
      if (!regions.isInWorkflow(call)) {
        continue;
      }

      const parts = memberCallParts(call);

      if (!parts || !appendMethods.has(parts.property)) {
        continue;
      }

      const arrVar = resolveVariable(context, parts.object);

      const appendsPromise = (call.arguments ?? []).some((arg) =>
        arg.type === 'SpreadElement'
          ? isPromiseArrayExpr(arg.argument)
          : isPromiseExpr(arg)
      );

      if (arrVar && appendsPromise && addUnique(arrayVars, arrVar, call)) {
        trackedChanged = true;
      }
    }

    for (const loop of collected.forOfStatements) {
      if (loop.await || !regions.isInWorkflow(loop)) {
        continue;
      }

      const collVar = resolveVariable(context, unwrapNode(loop.right));

      if (!collVar || !arrayVars.has(collVar)) {
        continue;
      }

      const left = loop.left;

      const decl =
        left?.type === 'VariableDeclaration'
          ? left.declarations?.[0]
          : undefined;

      const elVar =
        decl?.id?.type === 'Identifier'
          ? declaredVariableByName(context, decl, decl.id.name)
          : left?.type === 'Identifier'
            ? resolveVariable(context, left)
            : undefined;

      if (elVar && !forOfParent.has(elVar)) {
        forOfParent.set(elVar, collVar);
        addUnique(promiseVars, elVar, loop);
        trackedChanged = true;
      }
    }
  }

  const consumed = new Set<ScopeVariable>();

  const appendTargetVar = (call: AstNode): ScopeVariable | undefined => {
    const parts = memberCallParts(call);

    if (!parts || !appendMethods.has(parts.property)) {
      return undefined;
    }

    const v = resolveVariable(context, parts.object);

    return v && arrayVars.has(v) ? v : undefined;
  };

  const isConsumed = (node: AstNode): boolean => {
    let current = node;

    while (current.parent) {
      const { child, parent } = unwrappedParent(current);

      if (!parent) {
        return false;
      }

      if (
        parent.type === 'AwaitExpression' ||
        parent.type === 'ReturnStatement' ||
        (parent.type === 'ArrowFunctionExpression' && parent.body === child) ||
        isChainedObject(child, parent)
      ) {
        return true;
      }

      if (
        parent.type === 'ConditionalExpression' ||
        parent.type === 'LogicalExpression' ||
        parent.type === 'ArrayExpression' ||
        parent.type === 'SpreadElement'
      ) {
        current = parent;

        continue;
      }

      if (
        parent.type === 'CallExpression' &&
        parent.arguments?.includes(child)
      ) {
        if (isPromiseMethod(context, parent, combinatorMethods)) {
          return true;
        }

        const callee = unwrapNode(parent.callee);

        const calleeVar =
          callee?.type === 'Identifier'
            ? resolveVariable(context, callee)
            : undefined;

        if (calleeVar && executorCallbacks.has(calleeVar)) {
          return true;
        }

        const targetArr = appendTargetVar(parent);

        return targetArr ? consumed.has(targetArr) : isConsumed(parent);
      }

      if (
        parent.type === 'VariableDeclarator' &&
        parent.init === child &&
        parent.id?.type === 'Identifier'
      ) {
        const v = declaredVariableByName(context, parent, parent.id.name);

        return v !== undefined && consumed.has(v);
      }

      if (
        parent.type === 'AssignmentExpression' &&
        parent.right === child &&
        parent.left?.type === 'Identifier'
      ) {
        const v = resolveVariable(context, parent.left);

        return v !== undefined && consumed.has(v);
      }

      return (
        parent.type === 'ForOfStatement' &&
        parent.right === child &&
        parent.await === true
      );
    }

    return false;
  };

  let consumedChanged = true;

  while (consumedChanged) {
    consumedChanged = false;

    for (const variable of [...promiseVars.keys(), ...arrayVars.keys()]) {
      if (consumed.has(variable)) {
        continue;
      }

      const hasConsumingRead = variable.references.some(
        (ref) =>
          (!ref.isWrite() || ref.isReadWrite()) &&
          ref.identifier !== undefined &&
          isConsumed(ref.identifier)
      );

      if (!hasConsumingRead) {
        continue;
      }

      consumed.add(variable);
      consumedChanged = true;

      const parentColl = forOfParent.get(variable);

      if (parentColl) {
        consumed.add(parentColl);
      }
    }
  }

  const reportedSet = new Set<AstNode>();
  const promiseNodes: AstNode[] = [];
  const forEachCalls: AstNode[] = [];

  const record = (node: AstNode) => {
    if (!reportedSet.has(node)) {
      reportedSet.add(node);
      promiseNodes.push(node);
    }
  };

  const checkDirect = (node: AstNode) => {
    if (!regions.isInWorkflow(node)) {
      return;
    }

    const { child, parent } = unwrappedParent(node);

    if (!parent) {
      return;
    }

    const handledByParent =
      parent.type === 'VariableDeclarator' ||
      parent.type === 'AssignmentExpression' ||
      parent.type === 'ArrayExpression' ||
      parent.type === 'SpreadElement' ||
      isChainedObject(child, parent) ||
      (parent.type === 'CallExpression' &&
        parent.arguments?.includes(child) === true &&
        (isPromiseMethod(context, parent, combinatorMethods) ||
          appendTargetVar(parent) !== undefined));

    if (handledByParent) {
      return;
    }

    if (parent.type === 'UnaryExpression' && parent.operator === 'void') {
      record(parent);

      return;
    }

    if (parent.type === 'ExpressionStatement') {
      record(node);

      return;
    }

    if (parent.type === 'SequenceExpression') {
      if (parent.expressions?.[parent.expressions.length - 1] !== child) {
        record(node);
      }

      return;
    }

    if (isConsumed(node)) {
      return;
    }

    let ancestor = node.parent;

    while (ancestor && !functionTypes.has(ancestor.type)) {
      if (
        ancestor.type === 'CallExpression' &&
        (isPromiseExpr(ancestor) || callsCallback(ancestor, 'map'))
      ) {
        return;
      }

      ancestor = ancestor.parent;
    }

    record(node);
  };

  for (const call of collected.calls) {
    if (!regions.isInWorkflow(call)) {
      continue;
    }

    if (!isStepsOnly && callsCallback(call, 'forEach')) {
      forEachCalls.push(call);
    } else if (isPromiseExpr(call) || callsCallback(call, 'map')) {
      checkDirect(call);
    }
  }

  if (!isStepsOnly) {
    for (const expr of collected.newExpressions) {
      if (isUnshadowedGlobal(context, expr.callee, 'Promise')) {
        checkDirect(expr);
      }
    }

    for (const expr of collected.importExpressions) {
      checkDirect(expr);
    }
  }

  for (const [variable, sources] of [
    ...promiseVars.entries(),
    ...arrayVars.entries(),
  ]) {
    if (consumed.has(variable) || forOfParent.has(variable)) {
      continue;
    }

    for (const source of sources) {
      if (!promiseNodes.some((node) => isAncestor(node, source))) {
        record(source);
      }
    }
  }

  return { forEachCalls, promiseNodes };
};

export const findUnawaitedWorkflowPromises = (
  context: ScopeContext,
  collected: CollectedPromiseAst,
  mode: PromiseAnalysisMode
): UnawaitedPromiseFindings => {
  const ast = context.sourceCode.ast;
  const cachedByMode = ast ? findingsCache.get(ast) : undefined;
  const cached = cachedByMode?.get(mode);

  if (cached) {
    return cached;
  }

  const findings = computeFindings(context, collected, mode);

  if (ast) {
    const map = cachedByMode ?? new Map();
    map.set(mode, findings);
    findingsCache.set(ast, map);
  }

  return findings;
};
