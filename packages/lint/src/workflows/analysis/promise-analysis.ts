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
  type WorkflowRegions,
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

type DeclaratorBinding = {
  declarator: AstNode;
  init: AstNode;
  variable: ScopeVariable;
};

type PromiseTrackingState = {
  forOfElementToCollection: Map<ScopeVariable, ScopeVariable>;
  promiseArrayVariables: Map<ScopeVariable, AstNode[]>;
  promiseExecutorCallbacks: Set<ScopeVariable>;
  promiseVariables: Map<ScopeVariable, AstNode[]>;
};

type PromisePredicates = {
  callsTrackedCallback: (
    node: AstNode,
    methodName: 'map' | 'forEach',
    visited?: Set<AstNode>
  ) => boolean;
  isTrackedPromiseArrayExpression: (
    node: AstNode | null | undefined,
    visited?: Set<AstNode>
  ) => boolean;
  isTrackedPromiseExpression: (
    node: AstNode | null | undefined,
    visited?: Set<AstNode>
  ) => boolean;
};

const promiseCombinatorMethods = new Set(['all', 'allSettled', 'any', 'race']);

const promiseStaticMethods = new Set([
  'all',
  'allSettled',
  'any',
  'race',
  'reject',
  'resolve',
  'try',
]);

const promiseChainMethods = new Set(['catch', 'finally', 'then']);
const arrayAppendMethods = new Set(['push', 'unshift']);
const PROMISE_EXECUTOR_CALLBACK_COUNT = 2;

const findingsCacheByAst = new WeakMap<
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

  const visitors = {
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
  };

  const collected = (): CollectedPromiseAst => ({
    ...base.program,
    assignments,
    forOfStatements,
    importExpressions,
    newExpressions,
    returnStatementsByFunction,
  });

  return { collected, visitors };
};

const isPromiseMethodCall = (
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
  const parts = memberCallParts(node);
  const subtle = parts?.object;

  return (
    subtle?.type === 'MemberExpression' &&
    !subtle.computed &&
    propertyName(subtle.property) === 'subtle' &&
    isUnshadowedGlobal(context, subtle.object, 'crypto')
  );
};

const isMemberMethodCall = (
  node: AstNode | null | undefined,
  methods: Set<string>
): boolean => {
  const parts = memberCallParts(node);

  return parts !== undefined && methods.has(parts.property);
};

const unwrapTypeAnnotation = (
  typeAnnotation: AstNode | null | undefined
): AstNode | undefined =>
  typeAnnotation?.type === 'TSTypeAnnotation'
    ? typeAnnotation.typeAnnotation
    : (typeAnnotation ?? undefined);

const isPromiseTypeAnnotation = (
  context: ScopeContext,
  typeAnnotation: AstNode | null | undefined
): boolean => typeNameMatches(context, typeAnnotation, 'Promise', false);

const isFunctionReturningPromiseType = (
  context: ScopeContext,
  typeAnnotation: AstNode | null | undefined
): boolean => {
  const inner = unwrapTypeAnnotation(typeAnnotation);

  return (
    inner?.type === 'TSFunctionType' &&
    isPromiseTypeAnnotation(context, inner.returnType)
  );
};

const isPromiseArrayTypeAnnotation = (
  context: ScopeContext,
  typeAnnotation: AstNode | null | undefined
): boolean => {
  const inner = unwrapTypeAnnotation(typeAnnotation);

  if (!inner) {
    return false;
  }

  if (inner.type === 'TSArrayType') {
    return isPromiseTypeAnnotation(context, inner.elementType);
  }

  if (
    inner.type === 'TSTypeReference' &&
    inner.typeName?.type === 'Identifier' &&
    (inner.typeName.name === 'Array' || inner.typeName.name === 'ReadonlyArray')
  ) {
    return isPromiseTypeAnnotation(context, inner.typeArguments?.params?.[0]);
  }

  return false;
};

const appendUniqueNode = (
  index: Map<ScopeVariable, AstNode[]>,
  variable: ScopeVariable,
  sourceNode: AstNode
): boolean => {
  const sourceNodes = index.get(variable) ?? [];

  if (sourceNodes.includes(sourceNode)) {
    return false;
  }

  sourceNodes.push(sourceNode);
  index.set(variable, sourceNodes);

  return true;
};

const isChainedPromiseObject = (child: AstNode, parent: AstNode): boolean =>
  parent.type === 'MemberExpression' &&
  parent.object === child &&
  !parent.computed &&
  promiseChainMethods.has(propertyName(parent.property) ?? '') &&
  parent.parent?.type === 'CallExpression' &&
  parent.parent.callee === parent;

const resolvedArrayAppendTarget = (
  context: ScopeContext,
  call: AstNode,
  promiseArrayVariables: Map<ScopeVariable, AstNode[]>
): ScopeVariable | undefined => {
  const parts = memberCallParts(call);

  if (!parts || !arrayAppendMethods.has(parts.property)) {
    return undefined;
  }

  const targetVariable = resolveVariable(context, parts.object);

  return targetVariable && promiseArrayVariables.has(targetVariable)
    ? targetVariable
    : undefined;
};

const collectPromiseExecutorCallbacks = (
  context: ScopeContext,
  newExpressions: AstNode[]
): Set<ScopeVariable> => {
  const callbacks = new Set<ScopeVariable>();

  for (const expr of newExpressions) {
    if (!isUnshadowedGlobal(context, expr.callee, 'Promise')) {
      continue;
    }

    const executor = unwrapNode(expr.arguments?.[0]);

    if (!executor || !functionTypes.has(executor.type)) {
      continue;
    }

    for (const param of (executor.params ?? []).slice(
      0,
      PROMISE_EXECUTOR_CALLBACK_COUNT
    )) {
      const binding = parameterBindingNode(param);

      if (binding?.type !== 'Identifier') {
        continue;
      }

      const variable = declaredVariableByName(context, executor, binding.name);

      if (variable) {
        callbacks.add(variable);
      }
    }
  }

  return callbacks;
};

const collectWorkflowDeclaratorBindings = (
  context: ScopeContext,
  declarators: AstNode[],
  regions: WorkflowRegions
): DeclaratorBinding[] => {
  const bindings: DeclaratorBinding[] = [];

  for (const declarator of declarators) {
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
      bindings.push({ declarator, init: declarator.init, variable });
    }
  }

  return bindings;
};

const seedAnnotatedPromiseVariables = (
  context: ScopeContext,
  bindings: DeclaratorBinding[],
  state: PromiseTrackingState
) => {
  for (const { declarator, init, variable } of bindings) {
    const typeAnnotation = declarator.id?.typeAnnotation;

    if (isPromiseTypeAnnotation(context, typeAnnotation)) {
      appendUniqueNode(state.promiseVariables, variable, init);

      continue;
    }

    if (!isPromiseArrayTypeAnnotation(context, typeAnnotation)) {
      continue;
    }

    const unwrappedInit = unwrapNode(init);

    if (
      unwrappedInit?.type === 'ArrayExpression' &&
      (unwrappedInit.elements?.length ?? 0) === 0
    ) {
      state.promiseArrayVariables.set(
        variable,
        state.promiseArrayVariables.get(variable) ?? []
      );
    } else {
      appendUniqueNode(state.promiseArrayVariables, variable, init);
    }
  }
};

const createPromisePredicates = (
  context: ScopeContext,
  collected: CollectedPromiseAst,
  regions: WorkflowRegions,
  state: PromiseTrackingState,
  isStepsOnly: boolean
): PromisePredicates => {
  const shouldSkipNestedSteps = isRuleActive(context, 'no-nested-steps');

  const isWorkflowStepCall = (node: AstNode): boolean =>
    node.type === 'CallExpression' &&
    workflowStepCallMethod(context, node, regions.stepVariables) !== undefined;

  const isSkippedNestedStep = (node: AstNode): boolean =>
    shouldSkipNestedSteps &&
    isWorkflowStepCall(node) &&
    regions.isInsideStepDo(node);

  const functionReturnsTrackedPromise = (
    fn: AstNode | undefined,
    visited = new Set<AstNode>()
  ): boolean => {
    if (!fn || !functionTypes.has(fn.type) || visited.has(fn)) {
      return false;
    }

    if (
      !isStepsOnly &&
      (fn.async === true || isPromiseTypeAnnotation(context, fn.returnType))
    ) {
      return true;
    }

    visited.add(fn);

    if (
      fn.type === 'ArrowFunctionExpression' &&
      fn.body &&
      !Array.isArray(fn.body) &&
      fn.body.type !== 'BlockStatement'
    ) {
      return isTrackedPromiseExpression(fn.body, visited);
    }

    const returns = (collected.returnStatementsByFunction.get(fn) ?? []).filter(
      (statement) =>
        statement.argument !== null && statement.argument !== undefined
    );

    return (
      returns.length > 0 &&
      returns.every((statement) =>
        isTrackedPromiseExpression(statement.argument, visited)
      )
    );
  };

  const callsTrackedCallback = (
    node: AstNode,
    methodName: 'map' | 'forEach',
    visited = new Set<AstNode>()
  ): boolean => {
    const parts = memberCallParts(node);

    if (parts?.property !== methodName) {
      return false;
    }

    const callbackArg = unwrapNode(node.arguments?.[0]);

    const callbackFn =
      callbackArg && functionTypes.has(callbackArg.type)
        ? callbackArg
        : referencedFunction(context, callbackArg);

    return functionReturnsTrackedPromise(callbackFn, visited);
  };

  const isTrackedCallExpression = (
    target: AstNode,
    visited: Set<AstNode>
  ): boolean => {
    if (isWorkflowStepCall(target)) {
      return !isSkippedNestedStep(target);
    }

    if (isPromiseMethodCall(context, target, promiseCombinatorMethods)) {
      return isStepsOnly
        ? isTrackedPromiseArrayExpression(target.arguments?.[0], visited)
        : true;
    }

    if (isMemberMethodCall(target, promiseChainMethods)) {
      const parts = memberCallParts(target);

      return isStepsOnly
        ? isTrackedPromiseExpression(parts?.object, visited)
        : true;
    }

    if (
      !isStepsOnly &&
      (isPromiseMethodCall(context, target, promiseStaticMethods) ||
        isCryptoSubtleCall(context, target) ||
        isUnshadowedGlobal(context, target.callee, 'fetch'))
    ) {
      return true;
    }

    const callee = unwrapNode(target.callee);

    if (callee && functionTypes.has(callee.type)) {
      return functionReturnsTrackedPromise(callee, visited);
    }

    const called = referencedFunction(context, callee);

    if (called && functionReturnsTrackedPromise(called, visited)) {
      return true;
    }

    if (isStepsOnly || callee?.type !== 'Identifier') {
      return false;
    }

    const defNode = resolveVariable(context, callee)?.defs[0]?.node;

    const typedId =
      defNode?.type === 'VariableDeclarator'
        ? defNode.id
        : parameterBindingNode(defNode);

    return (
      typedId !== undefined &&
      isFunctionReturningPromiseType(context, typedId.typeAnnotation)
    );
  };

  const isTrackedPromiseExpression = (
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
      return isTrackedCallExpression(target, visited);
    }

    if (target.type === 'Identifier') {
      const variable = resolveVariable(context, target);

      return variable !== undefined && state.promiseVariables.has(variable);
    }

    if (target.type === 'ConditionalExpression') {
      const consequent = Array.isArray(target.consequent)
        ? undefined
        : target.consequent;

      return (
        isTrackedPromiseExpression(consequent, visited) ||
        isTrackedPromiseExpression(target.alternate, visited)
      );
    }

    if (target.type === 'LogicalExpression') {
      return (
        isTrackedPromiseExpression(target.left, visited) ||
        isTrackedPromiseExpression(target.right, visited)
      );
    }

    return false;
  };

  const isTrackedPromiseArrayExpression = (
    node: AstNode | null | undefined,
    visited = new Set<AstNode>()
  ): boolean => {
    const target = unwrapNode(node);

    if (!target || visited.has(target)) {
      return false;
    }

    visited.add(target);

    if (target.type === 'ArrayExpression') {
      return (target.elements ?? []).some((element) => {
        if (!element) {
          return false;
        }

        return element.type === 'SpreadElement'
          ? isTrackedPromiseArrayExpression(element.argument, visited)
          : isTrackedPromiseExpression(element, visited);
      });
    }

    if (target.type === 'CallExpression') {
      return callsTrackedCallback(target, 'map', visited);
    }

    if (target.type === 'Identifier') {
      const variable = resolveVariable(context, target);

      return (
        variable !== undefined && state.promiseArrayVariables.has(variable)
      );
    }

    return false;
  };

  return {
    callsTrackedCallback,
    isTrackedPromiseArrayExpression,
    isTrackedPromiseExpression,
  };
};

const propagateTrackedVariables = (
  context: ScopeContext,
  collected: CollectedPromiseAst,
  regions: WorkflowRegions,
  declaratorBindings: DeclaratorBinding[],
  state: PromiseTrackingState,
  predicates: PromisePredicates
) => {
  const trackAssignedExpression = (
    variable: ScopeVariable,
    assignedNode: AstNode
  ): boolean => {
    if (predicates.isTrackedPromiseExpression(assignedNode)) {
      return appendUniqueNode(state.promiseVariables, variable, assignedNode);
    }

    if (predicates.isTrackedPromiseArrayExpression(assignedNode)) {
      return appendUniqueNode(
        state.promiseArrayVariables,
        variable,
        assignedNode
      );
    }

    return false;
  };

  let trackedChanged = true;

  while (trackedChanged) {
    trackedChanged = false;

    for (const { init, variable } of declaratorBindings) {
      if (trackAssignedExpression(variable, init)) {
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

      if (variable && trackAssignedExpression(variable, assignment.right)) {
        trackedChanged = true;
      }
    }

    for (const call of collected.calls) {
      if (!regions.isInWorkflow(call)) {
        continue;
      }

      const parts = memberCallParts(call);

      if (!parts || !arrayAppendMethods.has(parts.property)) {
        continue;
      }

      const arrayVariable = resolveVariable(context, parts.object);

      if (!arrayVariable) {
        continue;
      }

      const appendsPromise = (call.arguments ?? []).some((argument) =>
        argument.type === 'SpreadElement'
          ? predicates.isTrackedPromiseArrayExpression(argument.argument)
          : predicates.isTrackedPromiseExpression(argument)
      );

      if (
        appendsPromise &&
        appendUniqueNode(state.promiseArrayVariables, arrayVariable, call)
      ) {
        trackedChanged = true;
      }
    }

    for (const loop of collected.forOfStatements) {
      if (loop.await || !regions.isInWorkflow(loop)) {
        continue;
      }

      const collectionVar = resolveVariable(context, unwrapNode(loop.right));

      if (!collectionVar || !state.promiseArrayVariables.has(collectionVar)) {
        continue;
      }

      const left = loop.left;

      const declarator =
        left?.type === 'VariableDeclaration'
          ? left.declarations?.[0]
          : undefined;

      const elementVar =
        declarator?.id?.type === 'Identifier'
          ? declaredVariableByName(context, declarator, declarator.id.name)
          : left?.type === 'Identifier'
            ? resolveVariable(context, left)
            : undefined;

      if (elementVar && !state.forOfElementToCollection.has(elementVar)) {
        state.forOfElementToCollection.set(elementVar, collectionVar);
        appendUniqueNode(state.promiseVariables, elementVar, loop);
        trackedChanged = true;
      }
    }
  }
};

const createConsumptionChecker = (
  context: ScopeContext,
  state: PromiseTrackingState,
  consumedVariables: Set<ScopeVariable>
) => {
  const isCallArgumentConsumed = (call: AstNode): boolean => {
    if (isPromiseMethodCall(context, call, promiseCombinatorMethods)) {
      return true;
    }

    const callee = unwrapNode(call.callee);

    if (callee?.type === 'Identifier') {
      const calleeVar = resolveVariable(context, callee);

      if (calleeVar && state.promiseExecutorCallbacks.has(calleeVar)) {
        return true;
      }
    }

    const appendTarget = resolvedArrayAppendTarget(
      context,
      call,
      state.promiseArrayVariables
    );

    if (appendTarget) {
      return consumedVariables.has(appendTarget);
    }

    return isExpressionConsumed(call);
  };

  const isExpressionConsumed = (node: AstNode): boolean => {
    let current = node;

    while (current.parent) {
      const { child, parent } = unwrappedParent(current);

      if (!parent) {
        return false;
      }

      if (
        parent.type === 'AwaitExpression' ||
        parent.type === 'ReturnStatement' ||
        (parent.type === 'ArrowFunctionExpression' && parent.body === child)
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

      if (isChainedPromiseObject(child, parent)) {
        return true;
      }

      if (
        parent.type === 'CallExpression' &&
        parent.arguments?.includes(child)
      ) {
        return isCallArgumentConsumed(parent);
      }

      if (
        parent.type === 'VariableDeclarator' &&
        parent.init === child &&
        parent.id?.type === 'Identifier'
      ) {
        const targetVar = declaredVariableByName(
          context,
          parent,
          parent.id.name
        );

        return targetVar !== undefined && consumedVariables.has(targetVar);
      }

      if (
        parent.type === 'AssignmentExpression' &&
        parent.right === child &&
        parent.left?.type === 'Identifier'
      ) {
        const targetVar = resolveVariable(context, parent.left);

        return targetVar !== undefined && consumedVariables.has(targetVar);
      }

      if (parent.type === 'ForOfStatement' && parent.right === child) {
        return parent.await === true;
      }

      return false;
    }

    return false;
  };

  return isExpressionConsumed;
};

const resolveConsumedVariables = (
  state: PromiseTrackingState,
  consumedVariables: Set<ScopeVariable>,
  isExpressionConsumed: (node: AstNode) => boolean
) => {
  let consumedChanged = true;

  while (consumedChanged) {
    consumedChanged = false;

    const checkTracked = (variable: ScopeVariable) => {
      if (consumedVariables.has(variable)) {
        return;
      }

      for (const reference of variable.references) {
        if (reference.isWrite() && !reference.isReadWrite()) {
          continue;
        }

        const identifier = reference.identifier;

        if (!identifier || !isExpressionConsumed(identifier)) {
          continue;
        }

        consumedVariables.add(variable);
        consumedChanged = true;

        const parentCollection = state.forOfElementToCollection.get(variable);

        if (parentCollection && !consumedVariables.has(parentCollection)) {
          consumedVariables.add(parentCollection);
        }

        return;
      }
    };

    for (const variable of state.promiseVariables.keys()) {
      checkTracked(variable);
    }

    for (const variable of state.promiseArrayVariables.keys()) {
      checkTracked(variable);
    }
  }
};

const collectFindings = (
  context: ScopeContext,
  collected: CollectedPromiseAst,
  regions: WorkflowRegions,
  state: PromiseTrackingState,
  predicates: PromisePredicates,
  consumedVariables: Set<ScopeVariable>,
  isExpressionConsumed: (node: AstNode) => boolean,
  isStepsOnly: boolean
): UnawaitedPromiseFindings => {
  const reportedSet = new Set<AstNode>();
  const promiseNodes: AstNode[] = [];
  const forEachCalls: AstNode[] = [];

  const recordPromiseNode = (node: AstNode) => {
    if (reportedSet.has(node)) {
      return;
    }

    reportedSet.add(node);
    promiseNodes.push(node);
  };

  const isHandledByParentExpression = (
    child: AstNode,
    parent: AstNode
  ): boolean => {
    if (
      parent.type === 'VariableDeclarator' ||
      parent.type === 'AssignmentExpression' ||
      parent.type === 'ArrayExpression' ||
      parent.type === 'SpreadElement' ||
      isChainedPromiseObject(child, parent)
    ) {
      return true;
    }

    if (
      parent.type !== 'CallExpression' ||
      !parent.arguments?.includes(child)
    ) {
      return false;
    }

    return (
      isPromiseMethodCall(context, parent, promiseCombinatorMethods) ||
      resolvedArrayAppendTarget(
        context,
        parent,
        state.promiseArrayVariables
      ) !== undefined
    );
  };

  const checkDirectExpression = (node: AstNode) => {
    if (!regions.isInWorkflow(node)) {
      return;
    }

    const { child, parent } = unwrappedParent(node);

    if (!parent || isHandledByParentExpression(child, parent)) {
      return;
    }

    if (parent.type === 'UnaryExpression' && parent.operator === 'void') {
      recordPromiseNode(parent);

      return;
    }

    if (parent.type === 'ExpressionStatement') {
      recordPromiseNode(node);

      return;
    }

    if (parent.type === 'SequenceExpression') {
      const last = parent.expressions?.[parent.expressions.length - 1];

      if (last !== child) {
        recordPromiseNode(node);
      }

      return;
    }

    if (isExpressionConsumed(node)) {
      return;
    }

    let ancestor = node.parent;

    while (ancestor && !functionTypes.has(ancestor.type)) {
      if (
        ancestor.type === 'CallExpression' &&
        (predicates.isTrackedPromiseExpression(ancestor) ||
          predicates.callsTrackedCallback(ancestor, 'map'))
      ) {
        return;
      }

      ancestor = ancestor.parent;
    }

    recordPromiseNode(node);
  };

  for (const call of collected.calls) {
    if (!regions.isInWorkflow(call)) {
      continue;
    }

    if (!isStepsOnly && predicates.callsTrackedCallback(call, 'forEach')) {
      forEachCalls.push(call);

      continue;
    }

    if (
      predicates.isTrackedPromiseExpression(call) ||
      predicates.callsTrackedCallback(call, 'map')
    ) {
      checkDirectExpression(call);
    }
  }

  if (!isStepsOnly) {
    for (const expr of collected.newExpressions) {
      if (isUnshadowedGlobal(context, expr.callee, 'Promise')) {
        checkDirectExpression(expr);
      }
    }

    for (const expr of collected.importExpressions) {
      checkDirectExpression(expr);
    }
  }

  const collectUnconsumedMap = (
    index: Map<ScopeVariable, AstNode[]>,
    shouldSkipForOfElements: boolean
  ) => {
    for (const [variable, sources] of index) {
      if (
        consumedVariables.has(variable) ||
        (shouldSkipForOfElements &&
          state.forOfElementToCollection.has(variable))
      ) {
        continue;
      }

      for (const source of sources) {
        if (!promiseNodes.some((node) => isAncestor(node, source))) {
          recordPromiseNode(source);
        }
      }
    }
  };

  collectUnconsumedMap(state.promiseVariables, true);
  collectUnconsumedMap(state.promiseArrayVariables, false);

  return { forEachCalls, promiseNodes };
};

export const findUnawaitedWorkflowPromises = (
  context: ScopeContext,
  collected: CollectedPromiseAst,
  mode: PromiseAnalysisMode
): UnawaitedPromiseFindings => {
  const programAst = context.sourceCode.ast;

  const cachedByMode = programAst
    ? findingsCacheByAst.get(programAst)
    : undefined;

  const cached = cachedByMode?.get(mode);

  if (cached) {
    return cached;
  }

  const regions = collectWorkflowRegions(context, collected);

  if (regions.workflowFunctions.size === 0) {
    const empty: UnawaitedPromiseFindings = {
      forEachCalls: [],
      promiseNodes: [],
    };

    if (programAst) {
      const map = cachedByMode ?? new Map();
      map.set(mode, empty);
      findingsCacheByAst.set(programAst, map);
    }

    return empty;
  }

  const isStepsOnly = mode === 'steps-only';

  const state: PromiseTrackingState = {
    forOfElementToCollection: new Map(),
    promiseArrayVariables: new Map(),
    promiseExecutorCallbacks: collectPromiseExecutorCallbacks(
      context,
      collected.newExpressions
    ),
    promiseVariables: new Map(),
  };

  const declaratorBindings = collectWorkflowDeclaratorBindings(
    context,
    collected.declarators,
    regions
  );

  if (!isStepsOnly) {
    seedAnnotatedPromiseVariables(context, declaratorBindings, state);
  }

  const predicates = createPromisePredicates(
    context,
    collected,
    regions,
    state,
    isStepsOnly
  );

  propagateTrackedVariables(
    context,
    collected,
    regions,
    declaratorBindings,
    state,
    predicates
  );

  const consumedVariables = new Set<ScopeVariable>();

  const isExpressionConsumed = createConsumptionChecker(
    context,
    state,
    consumedVariables
  );

  resolveConsumedVariables(state, consumedVariables, isExpressionConsumed);

  const findings = collectFindings(
    context,
    collected,
    regions,
    state,
    predicates,
    consumedVariables,
    isExpressionConsumed,
    isStepsOnly
  );

  if (programAst) {
    const map = cachedByMode ?? new Map();
    map.set(mode, findings);
    findingsCacheByAst.set(programAst, map);
  }

  return findings;
};
