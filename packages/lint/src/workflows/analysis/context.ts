import {
  classMethods,
  declaredVariableByName,
  extendsCloudflareClass,
  functionTypes,
  isNodeInsideFunctions,
  memberCallParts,
  parameterBindingNode,
  referencedFunction,
  resolveVariable,
  typeNameMatches,
  unwrapNode,
  type AstNode,
  type ScopeContext,
  type ScopeVariable,
} from '../../ast.ts';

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

  return {
    program,
    visitors: {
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
    },
  };
};

const addDeclared = (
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
      addDeclared(context, variables, runMethod, param.name);
    }
  }

  for (const fn of program.functions) {
    for (const parameter of fn.params ?? []) {
      const binding = parameterBindingNode(parameter);

      if (
        binding?.type === 'Identifier' &&
        typeNameMatches(context, binding.typeAnnotation, typeName, true)
      ) {
        addDeclared(context, variables, fn, binding.name);
      }
    }
  }

  for (const declarator of program.declarators) {
    if (
      declarator.id?.type === 'Identifier' &&
      typeNameMatches(context, declarator.id.typeAnnotation, typeName, true)
    ) {
      addDeclared(context, variables, declarator, declarator.id.name);
    }
  }

  let changed = true;

  while (changed) {
    changed = false;

    for (const d of program.declarators) {
      if (d.id?.type !== 'Identifier') {
        continue;
      }

      const source = resolveVariable(context, unwrapNode(d.init));

      if (
        source &&
        variables.has(source) &&
        addDeclared(context, variables, d, d.id.name)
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
        const argVar = resolveVariable(context, unwrapNode(args[i]));
        const binding = parameterBindingNode(params[i]);

        if (
          argVar &&
          variables.has(argVar) &&
          binding?.type === 'Identifier' &&
          addDeclared(context, variables, called, binding.name)
        ) {
          changed = true;
        }
      }
    }
  }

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

export const stepDoOptionsNode = (call: AstNode): AstNode | undefined => {
  const args = call.arguments ?? [];

  return args.length >= STEP_DO_WITH_OPTIONS_ARG_COUNT ? args[1] : undefined;
};

export const stepDoCallbackNode = (
  context: ScopeContext,
  call: AstNode
): AstNode | undefined => {
  const args = call.arguments ?? [];

  const cb = unwrapNode(
    args.length >= STEP_DO_WITH_OPTIONS_ARG_COUNT
      ? args[STEP_DO_OPTIONS_CALLBACK_INDEX]
      : args[1]
  );

  if (!cb) {
    return undefined;
  }

  return functionTypes.has(cb.type) ? cb : referencedFunction(context, cb);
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

const regionsCache = new WeakMap<AstNode, WorkflowRegions>();

const expandReachable = (
  context: ScopeContext,
  calls: AstNode[],
  seed: Set<AstNode>,
  canFollow: (call: AstNode, called: AstNode) => boolean
): Set<AstNode> => {
  const reached = new Set<AstNode>(seed);
  let expanded = true;

  while (expanded) {
    expanded = false;

    for (const call of calls) {
      if (!isNodeInsideFunctions(call, reached)) {
        continue;
      }

      const called = referencedFunction(context, call.callee);

      if (called && !reached.has(called) && canFollow(call, called)) {
        reached.add(called);
        expanded = true;
      }
    }
  }

  return reached;
};

export const collectWorkflowRegions = (
  context: ScopeContext,
  program: WorkflowProgramIndex
): WorkflowRegions => {
  const ast = context.sourceCode.ast;
  const cached = ast ? regionsCache.get(ast) : undefined;

  if (cached) {
    return cached;
  }

  const stepVariables = collectWorkflowStepVariables(context, program);
  const eventVariables = collectWorkflowEventVariables(context, program);
  const stepDoCallbacks = new Set<AstNode>();

  for (const call of program.calls) {
    if (workflowStepCallMethod(context, call, stepVariables) === 'do') {
      const cb = stepDoCallbackNode(context, call);

      if (cb) {
        stepDoCallbacks.add(cb);
      }
    }
  }

  const roots = new Set<AstNode>();

  for (const classNode of program.workflowClasses) {
    for (const method of classMethods(classNode).values()) {
      roots.add(method);
    }
  }

  for (const fn of program.functions) {
    for (const parameter of fn.params ?? []) {
      const binding = parameterBindingNode(parameter);

      const variable =
        binding?.type === 'Identifier'
          ? declaredVariableByName(context, fn, binding.name)
          : undefined;

      if (
        variable &&
        (stepVariables.has(variable) || eventVariables.has(variable))
      ) {
        roots.add(fn);
      }
    }
  }

  const workflowFunctions = expandReachable(
    context,
    program.calls,
    roots,
    () => true
  );

  const stepReached = expandReachable(
    context,
    program.calls,
    stepDoCallbacks,
    () => true
  );

  const topLevelWorkflowFunctions = expandReachable(
    context,
    program.calls,
    roots,
    (call, called) =>
      !isNodeInsideFunctions(call, stepReached) && !stepDoCallbacks.has(called)
  );

  const regions: WorkflowRegions = {
    eventVariables,
    isInsideStepDo: (node: AstNode) => isNodeInsideFunctions(node, stepReached),
    isInTopLevelWorkflow: (node: AstNode) =>
      isNodeInsideFunctions(node, topLevelWorkflowFunctions) &&
      !isNodeInsideFunctions(node, stepDoCallbacks),
    isInWorkflow: (node: AstNode) =>
      isNodeInsideFunctions(node, workflowFunctions),
    stepDoCallbacks,
    stepVariables,
    topLevelWorkflowFunctions,
    workflowFunctions,
  };

  if (ast) {
    regionsCache.set(ast, regions);
  }

  return regions;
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
      parent.arguments?.[0] === current &&
      workflowStepCallMethod(context, parent, stepVariables) !== undefined
    ) {
      return true;
    }

    current = parent;
  }

  return false;
};
