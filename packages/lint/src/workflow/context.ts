import {
  classMethods,
  declaredVariableByName,
  enclosingFunction,
  extendsCloudflareClass,
  functionTypes,
  isAncestor,
  parameterBindingNode,
  propertyName,
  referencedFunction,
  resolveVariable,
  typeNameMatches,
  unwrapNode,
  type AstNode,
  type ScopeContext,
  type ScopeVariable,
} from '../ast.ts';

export const workflowStepMethods = new Set([
  'do',
  'sleep',
  'sleepUntil',
  'waitForEvent',
]);

export type WorkflowProgramIndex = {
  workflowClasses: Set<AstNode>;
  functions: AstNode[];
  calls: AstNode[];
  declarators: AstNode[];
};

const STEP_DO_WITH_OPTIONS_ARG_COUNT = 3;
const STEP_DO_OPTIONS_CALLBACK_INDEX = 2;

export const isUnshadowedGlobal = (
  context: ScopeContext,
  node: AstNode | null | undefined,
  name: string
): boolean => {
  const identifierNode = unwrapNode(node);

  if (identifierNode?.type !== 'Identifier' || identifierNode.name !== name) {
    return false;
  }

  const variable = resolveVariable(context, identifierNode);

  return variable === undefined || variable.defs.length === 0;
};

export const memberCallParts = (
  node: AstNode | null | undefined
): { object: AstNode | undefined; property: string } | undefined => {
  const target = unwrapNode(node);

  if (target?.type !== 'CallExpression') {
    return undefined;
  }

  const callee = unwrapNode(target.callee);

  if (callee?.type !== 'MemberExpression' || callee.computed) {
    return undefined;
  }

  const property = propertyName(callee.property);

  return property === undefined
    ? undefined
    : { object: unwrapNode(callee.object), property };
};

export const createWorkflowCollector = (context: ScopeContext) => {
  const program: WorkflowProgramIndex = {
    workflowClasses: new Set<AstNode>(),
    functions: [],
    calls: [],
    declarators: [],
  };

  const recordClass = (node: AstNode) => {
    if (extendsCloudflareClass(context, node, 'WorkflowEntrypoint')) {
      program.workflowClasses.add(node);
    }
  };

  const recordFunction = (node: AstNode) => {
    program.functions.push(node);
  };

  const visitors = {
    ClassDeclaration: recordClass,
    ClassExpression: recordClass,
    ArrowFunctionExpression: recordFunction,
    FunctionDeclaration: recordFunction,
    FunctionExpression: recordFunction,
    VariableDeclarator(node: AstNode) {
      program.declarators.push(node);
    },
    CallExpression(node: AstNode) {
      program.calls.push(node);
    },
  };

  return { program, visitors };
};

const addDeclaredVariable = (
  context: ScopeContext,
  target: Set<ScopeVariable>,
  owner: AstNode,
  name: string | undefined
): boolean => {
  const variable = declaredVariableByName(context, owner, name);

  if (!variable || target.has(variable)) {
    return false;
  }

  target.add(variable);

  return true;
};

const propagateBindingsThroughCall = (
  context: ScopeContext,
  call: AstNode,
  variables: Set<ScopeVariable>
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
    const argVariable = resolveVariable(context, unwrapNode(args[index]));
    const binding = parameterBindingNode(params[index]);

    if (
      !argVariable ||
      !variables.has(argVariable) ||
      binding?.type !== 'Identifier'
    ) {
      continue;
    }

    if (addDeclaredVariable(context, variables, called, binding.name)) {
      changed = true;
    }
  }

  return changed;
};

const propagateBindingThroughCallsAndAliases = (
  context: ScopeContext,
  program: WorkflowProgramIndex,
  variables: Set<ScopeVariable>
) => {
  let changed = true;

  while (changed) {
    changed = false;

    for (const declarator of program.declarators) {
      if (declarator.id?.type !== 'Identifier') {
        continue;
      }

      const sourceVariable = resolveVariable(
        context,
        unwrapNode(declarator.init)
      );

      if (!sourceVariable || !variables.has(sourceVariable)) {
        continue;
      }

      if (
        addDeclaredVariable(context, variables, declarator, declarator.id.name)
      ) {
        changed = true;
      }
    }

    for (const call of program.calls) {
      if (propagateBindingsThroughCall(context, call, variables)) {
        changed = true;
      }
    }
  }
};

const collectTypedWorkflowBindings = (
  context: ScopeContext,
  program: WorkflowProgramIndex,
  runParamIndex: 0 | 1,
  typeName: 'WorkflowEvent' | 'WorkflowStep'
): Set<ScopeVariable> => {
  const variables = new Set<ScopeVariable>();

  for (const classNode of program.workflowClasses) {
    const runMethod = classMethods(classNode).get('run');
    const param = parameterBindingNode(runMethod?.params?.[runParamIndex]);

    if (runMethod && param?.type === 'Identifier') {
      addDeclaredVariable(context, variables, runMethod, param.name);
    }
  }

  for (const fn of program.functions) {
    for (const parameter of fn.params ?? []) {
      const binding = parameterBindingNode(parameter);

      const matchesType =
        binding?.type === 'Identifier' &&
        typeNameMatches(context, binding.typeAnnotation, typeName, true);

      if (matchesType && binding.name) {
        addDeclaredVariable(context, variables, fn, binding.name);
      }
    }
  }

  for (const declarator of program.declarators) {
    const matchesType =
      declarator.id?.type === 'Identifier' &&
      typeNameMatches(context, declarator.id.typeAnnotation, typeName, true);

    if (matchesType && declarator.id?.name) {
      addDeclaredVariable(context, variables, declarator, declarator.id.name);
    }
  }

  propagateBindingThroughCallsAndAliases(context, program, variables);

  return variables;
};

export const collectWorkflowStepVariables = (
  context: ScopeContext,
  program: WorkflowProgramIndex
): Set<ScopeVariable> =>
  collectTypedWorkflowBindings(context, program, 1, 'WorkflowStep');

export const collectWorkflowEventVariables = (
  context: ScopeContext,
  program: WorkflowProgramIndex
): Set<ScopeVariable> =>
  collectTypedWorkflowBindings(context, program, 0, 'WorkflowEvent');

export const workflowStepCallMethod = (
  context: ScopeContext,
  call: AstNode,
  stepVariables: Set<ScopeVariable>
): string | undefined => {
  const parts = memberCallParts(call);

  if (!parts || !workflowStepMethods.has(parts.property)) {
    return undefined;
  }

  const receiver = resolveVariable(context, parts.object);

  return receiver && stepVariables.has(receiver) ? parts.property : undefined;
};

export const stepDoCallbackNode = (
  context: ScopeContext,
  call: AstNode
): AstNode | undefined => {
  const args = call.arguments ?? [];

  const callbackArg = unwrapNode(
    args.length >= STEP_DO_WITH_OPTIONS_ARG_COUNT
      ? args[STEP_DO_OPTIONS_CALLBACK_INDEX]
      : args[1]
  );

  if (!callbackArg) {
    return undefined;
  }

  return functionTypes.has(callbackArg.type)
    ? callbackArg
    : referencedFunction(context, callbackArg);
};

export const isNodeInsideFunctions = (
  node: AstNode,
  functions: Set<AstNode>
): boolean => {
  let current = enclosingFunction(node);

  while (current) {
    if (functions.has(current)) {
      return true;
    }

    current = enclosingFunction(current);
  }

  return false;
};

export const collectStepDoCallbacks = (
  context: ScopeContext,
  program: WorkflowProgramIndex,
  stepVariables: Set<ScopeVariable>
): Set<AstNode> => {
  const callbacks = new Set<AstNode>();

  for (const call of program.calls) {
    if (workflowStepCallMethod(context, call, stepVariables) !== 'do') {
      continue;
    }

    const callback = stepDoCallbackNode(context, call);

    if (callback) {
      callbacks.add(callback);
    }
  }

  return callbacks;
};

export type WorkflowRegions = {
  eventVariables: Set<ScopeVariable>;
  isInsideStepDo: (node: AstNode) => boolean;
  isInTopLevelWorkflow: (node: AstNode) => boolean;
  isInWorkflow: (node: AstNode) => boolean;
  stepDoCallbacks: Set<AstNode>;
  stepVariables: Set<ScopeVariable>;
  topLevelWorkflowFunctions: Set<AstNode>;
  workflowFunctions: Set<AstNode>;
};

export const collectWorkflowRegions = (
  context: ScopeContext,
  program: WorkflowProgramIndex
): WorkflowRegions => {
  const stepVariables = collectWorkflowStepVariables(context, program);
  const eventVariables = collectWorkflowEventVariables(context, program);

  const stepDoCallbacks = collectStepDoCallbacks(
    context,
    program,
    stepVariables
  );

  const rootWorkflowFunctions = new Set<AstNode>();

  for (const classNode of program.workflowClasses) {
    for (const method of classMethods(classNode).values()) {
      rootWorkflowFunctions.add(method);
    }
  }

  for (const fn of program.functions) {
    for (const parameter of fn.params ?? []) {
      const binding = parameterBindingNode(parameter);

      if (binding?.type !== 'Identifier') {
        continue;
      }

      const variable = declaredVariableByName(context, fn, binding.name);

      if (
        variable &&
        (stepVariables.has(variable) || eventVariables.has(variable))
      ) {
        rootWorkflowFunctions.add(fn);
      }
    }
  }

  const workflowFunctions = new Set<AstNode>(rootWorkflowFunctions);
  const topLevelWorkflowFunctions = new Set<AstNode>(rootWorkflowFunctions);
  const stepCallbackReachedFunctions = new Set<AstNode>(stepDoCallbacks);

  let expanded = true;

  while (expanded) {
    expanded = false;

    for (const call of program.calls) {
      const called = referencedFunction(context, call.callee);

      if (!called) {
        continue;
      }

      if (
        isNodeInsideFunctions(call, workflowFunctions) &&
        !workflowFunctions.has(called)
      ) {
        workflowFunctions.add(called);
        expanded = true;
      }

      const insideStepCallback = isNodeInsideFunctions(
        call,
        stepCallbackReachedFunctions
      );

      if (insideStepCallback && !stepCallbackReachedFunctions.has(called)) {
        stepCallbackReachedFunctions.add(called);
        expanded = true;
      }

      if (
        !insideStepCallback &&
        isNodeInsideFunctions(call, topLevelWorkflowFunctions) &&
        !stepDoCallbacks.has(called) &&
        !topLevelWorkflowFunctions.has(called)
      ) {
        topLevelWorkflowFunctions.add(called);
        expanded = true;
      }
    }
  }

  const isInsideStepDo = (node: AstNode): boolean =>
    isNodeInsideFunctions(node, stepCallbackReachedFunctions);

  const isInWorkflow = (node: AstNode): boolean =>
    isNodeInsideFunctions(node, workflowFunctions);

  const isInTopLevelWorkflow = (node: AstNode): boolean =>
    isNodeInsideFunctions(node, topLevelWorkflowFunctions) &&
    !isNodeInsideFunctions(node, stepDoCallbacks);

  return {
    eventVariables,
    isInsideStepDo,
    isInTopLevelWorkflow,
    isInWorkflow,
    stepDoCallbacks,
    stepVariables,
    topLevelWorkflowFunctions,
    workflowFunctions,
  };
};

export const isInsideWorkflowStepNameArg = (
  context: ScopeContext,
  node: AstNode,
  stepVariables: Set<ScopeVariable>
): boolean => {
  let current: AstNode | undefined = node;

  while (current?.parent) {
    const parent: AstNode = current.parent;

    if (
      parent.type === 'CallExpression' &&
      parent.arguments?.[0] !== undefined &&
      (parent.arguments[0] === current ||
        isAncestor(parent.arguments[0], node)) &&
      workflowStepCallMethod(context, parent, stepVariables) !== undefined
    ) {
      return true;
    }

    current = parent;
  }

  return false;
};
