import { dirname, isAbsolute, relative, resolve } from 'node:path';

import {
  bodyMembers,
  declaredVariableByName,
  extendsCloudflareClass,
  functionTypes,
  isUnshadowedGlobal,
  memberCallParts,
  nodeValue,
  parameterBindingNode,
  propertyName,
  referencedFunction,
  resolveLocalValue,
  resolveVariable,
  singleVariableInitializer,
  unwrapNode,
  type AstNode,
  type RuleContext,
  type ScopeVariable,
} from '../ast.ts';
import {
  emptyHonoSymbols,
  exportedHonoSymbolsInFile,
  honoFluentMethods,
  isHonoPackageExport,
  isRelativeSpecifier,
  type ExportedHonoSymbols,
} from './require-hono-imports.ts';
import { canonicalPath, findNearestWranglerConfig } from './wrangler.ts';

type ReturnRecord = {
  inGuardedCatch: boolean;
  node: AstNode;
};

type InboundRequestParams = {
  requestVars: Set<ScopeVariable>;
  restParamVar: ScopeVariable | undefined;
};

type HonoAnalyzer = {
  context: RuleContext<'requireHonoFetch'>;
  relativeHonoExports: (specifier: string | undefined) => ExportedHonoSymbols;
};

const testFilePattern =
  /(?:^|[\\/])(?:__tests__|__mocks__|tests?)[\\/]|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

const unwrapAwait = (node: AstNode | null | undefined): AstNode | undefined => {
  const unwrapped = unwrapNode(node);

  if (unwrapped?.type === 'AwaitExpression') {
    return unwrapNode(unwrapped.argument);
  }

  return unwrapped;
};

const directChildStatements = (node: AstNode): AstNode[] => {
  const children: AstNode[] = [];

  const pushEntry = (entry: AstNode | AstNode[] | null | undefined) => {
    if (!entry) {
      return;
    }

    if (Array.isArray(entry)) {
      children.push(...entry);
    } else {
      children.push(entry);
    }
  };

  pushEntry(node.body);
  pushEntry(node.consequent);
  pushEntry(node.alternate);

  if (node.type === 'TryStatement') {
    pushEntry(node.block);
    pushEntry(node.handler);
    pushEntry(node.finalizer);
  }

  if (node.type === 'SwitchStatement') {
    pushEntry(node.cases);
  }

  return children;
};

const walkDirectStatements = (
  node: AstNode | null | undefined,
  visit: (current: AstNode) => void
) => {
  if (
    !node ||
    functionTypes.has(node.type) ||
    node.type === 'ClassDeclaration' ||
    node.type === 'ClassExpression'
  ) {
    return;
  }

  visit(node);

  if (node.type === 'VariableDeclaration') {
    for (const declarator of node.declarations ?? []) {
      visit(declarator);
    }

    return;
  }

  for (const child of directChildStatements(node)) {
    walkDirectStatements(child, visit);
  }
};

const shouldInspectFile = (
  context: RuleContext<'requireHonoFetch'>,
  filePath: string | undefined
): boolean => {
  if (!filePath) {
    return true;
  }

  const wranglerConfig = findNearestWranglerConfig(filePath, context.cwd);

  if (wranglerConfig?.mainPath) {
    return canonicalPath(wranglerConfig.mainPath) === filePath;
  }

  const cwd = context.cwd ? canonicalPath(context.cwd) : undefined;
  const relativePath = cwd ? relative(cwd, filePath) : undefined;

  const testCheckPath =
    relativePath && !relativePath.startsWith('..') && !isAbsolute(relativePath)
      ? relativePath
      : filePath;

  return !testFilePattern.test(testCheckPath);
};

const importedRelativeExport = (
  analyzer: HonoAnalyzer,
  definition: { node: AstNode; type: string } | undefined
): { exports: ExportedHonoSymbols; name: string } | undefined => {
  if (definition?.type !== 'ImportBinding') {
    return undefined;
  }

  const source = propertyName(definition.node.parent?.source);

  if (!isRelativeSpecifier(source)) {
    return undefined;
  }

  if (definition.node.type === 'ImportDefaultSpecifier') {
    return { exports: analyzer.relativeHonoExports(source), name: 'default' };
  }

  if (definition.node.type === 'ImportSpecifier') {
    const importedName = propertyName(definition.node.imported);

    if (importedName) {
      return {
        exports: analyzer.relativeHonoExports(source),
        name: importedName,
      };
    }
  }

  return undefined;
};

const resolveDeclaredClass = (
  context: RuleContext<'requireHonoFetch'>,
  node: AstNode | null | undefined
): AstNode | undefined => {
  const target = unwrapNode(node);

  if (
    target?.type === 'ClassDeclaration' ||
    target?.type === 'ClassExpression'
  ) {
    return target;
  }

  if (target?.type !== 'Identifier') {
    return undefined;
  }

  const definition = resolveVariable(context, target)?.defs[0];

  if (definition?.node.type === 'ClassDeclaration') {
    return definition.node;
  }

  if (definition?.type === 'Variable') {
    const init = unwrapNode(definition.node.init);

    return init?.type === 'ClassExpression' ? init : undefined;
  }

  return undefined;
};

const isHonoClassNode = (
  analyzer: HonoAnalyzer,
  classNode: AstNode | null | undefined,
  visitedClasses = new Set<AstNode>()
): boolean => {
  if (
    !classNode ||
    (classNode.type !== 'ClassDeclaration' &&
      classNode.type !== 'ClassExpression') ||
    visitedClasses.has(classNode)
  ) {
    return false;
  }

  visitedClasses.add(classNode);

  return isHonoConstructorCallee(
    analyzer,
    unwrapNode(classNode.superClass),
    visitedClasses
  );
};

const isHonoConstructorCallee = (
  analyzer: HonoAnalyzer,
  node: AstNode | null | undefined,
  visitedClasses = new Set<AstNode>()
): boolean => {
  const target = unwrapNode(node);

  if (!target) {
    return false;
  }

  if (target.type === 'MemberExpression' && !target.computed) {
    const definition = resolveVariable(analyzer.context, target.object)
      ?.defs[0];

    const source = propertyName(definition?.node.parent?.source);

    return (
      definition?.type === 'ImportBinding' &&
      definition.node.type === 'ImportNamespaceSpecifier' &&
      isHonoPackageExport(source, propertyName(target.property))
    );
  }

  if (target.type !== 'Identifier') {
    return false;
  }

  const definition = resolveVariable(analyzer.context, target)?.defs[0];

  if (definition?.type === 'ImportBinding') {
    const source = propertyName(definition.node.parent?.source);

    if (
      definition.node.type === 'ImportSpecifier' &&
      isHonoPackageExport(source, propertyName(definition.node.imported))
    ) {
      return true;
    }

    const relativeExport = importedRelativeExport(analyzer, definition);

    return (
      relativeExport !== undefined &&
      relativeExport.exports.classes.has(relativeExport.name)
    );
  }

  return isHonoClassNode(
    analyzer,
    resolveDeclaredClass(analyzer.context, target),
    visitedClasses
  );
};

const classHonoFields = (
  analyzer: HonoAnalyzer,
  classNode: AstNode
): Set<string> => {
  const candidates = new Set<string>();
  const tainted = new Set<string>();

  for (const member of bodyMembers(classNode)) {
    if (member.static) {
      continue;
    }

    if (member.type === 'PropertyDefinition') {
      const name = propertyName(member.key);
      const init = unwrapNode(nodeValue(member.value));

      if (!name || !init) {
        continue;
      }

      if (isHonoAppExpression(analyzer, init, undefined)) {
        candidates.add(name);
      } else {
        tainted.add(name);
      }

      continue;
    }

    if (member.type !== 'MethodDefinition') {
      continue;
    }

    const methodFn = nodeValue(member.value);

    if (!methodFn?.body || Array.isArray(methodFn.body)) {
      continue;
    }

    const isConstructor = member.kind === 'constructor';

    walkDirectStatements(methodFn.body, (stmt) => {
      if (
        stmt.type !== 'ExpressionStatement' ||
        stmt.expression?.type !== 'AssignmentExpression' ||
        stmt.expression.operator !== '='
      ) {
        return;
      }

      const left = unwrapNode(stmt.expression.left);

      if (
        left?.type !== 'MemberExpression' ||
        left.computed ||
        left.object?.type !== 'ThisExpression'
      ) {
        return;
      }

      const fieldName = propertyName(left.property);

      if (!fieldName) {
        return;
      }

      const right = unwrapNode(stmt.expression.right);

      if (
        isConstructor &&
        right &&
        isHonoAppExpression(analyzer, right, undefined)
      ) {
        candidates.add(fieldName);
      } else {
        tainted.add(fieldName);
      }
    });
  }

  const validFields = new Set<string>();

  for (const name of candidates) {
    if (!tainted.has(name)) {
      validFields.add(name);
    }
  }

  return validFields;
};

const isHonoFactoryFunction = (
  analyzer: HonoAnalyzer,
  fnNode: AstNode,
  ownerClassNode: AstNode | undefined,
  visitedNodes: Set<AstNode>
): boolean => {
  if (visitedNodes.has(fnNode) || !fnNode.body || Array.isArray(fnNode.body)) {
    return false;
  }

  const nextVisited = new Set(visitedNodes);
  nextVisited.add(fnNode);

  if (fnNode.body.type !== 'BlockStatement') {
    return isHonoAppExpression(
      analyzer,
      fnNode.body,
      ownerClassNode,
      nextVisited
    );
  }

  const returns: AstNode[] = [];

  walkDirectStatements(fnNode.body, (stmt) => {
    if (stmt.type === 'ReturnStatement') {
      returns.push(stmt);
    }
  });

  return (
    returns.length > 0 &&
    returns.every((ret) =>
      isHonoAppExpression(analyzer, ret.argument, ownerClassNode, nextVisited)
    )
  );
};

const isHonoAppExpression = (
  analyzer: HonoAnalyzer,
  node: AstNode | null | undefined,
  ownerClassNode: AstNode | undefined,
  visitedNodes = new Set<AstNode>()
): boolean => {
  const target = unwrapNode(node);

  if (!target || visitedNodes.has(target)) {
    return false;
  }

  const nextVisited = new Set(visitedNodes);
  nextVisited.add(target);

  if (target.type === 'NewExpression') {
    return isHonoConstructorCallee(analyzer, target.callee);
  }

  if (target.type === 'CallExpression') {
    const parts = memberCallParts(target);

    if (
      parts &&
      honoFluentMethods.has(parts.property) &&
      isHonoAppExpression(analyzer, parts.object, ownerClassNode, nextVisited)
    ) {
      return true;
    }

    const callee = unwrapNode(target.callee);

    if (callee?.type === 'Identifier') {
      const definition = resolveVariable(analyzer.context, callee)?.defs[0];
      const relativeExport = importedRelativeExport(analyzer, definition);

      if (
        relativeExport &&
        relativeExport.exports.factories.has(relativeExport.name)
      ) {
        return true;
      }
    }

    const fn = referencedFunction(analyzer.context, callee);

    return (
      fn !== undefined &&
      isHonoFactoryFunction(analyzer, fn, ownerClassNode, nextVisited)
    );
  }

  if (
    ownerClassNode &&
    target.type === 'MemberExpression' &&
    !target.computed &&
    target.object?.type === 'ThisExpression'
  ) {
    const fieldName = propertyName(target.property);

    return (
      fieldName !== undefined &&
      classHonoFields(analyzer, ownerClassNode).has(fieldName)
    );
  }

  if (target.type !== 'Identifier') {
    return false;
  }

  const appBinding = resolveVariable(analyzer.context, target);

  if (!appBinding) {
    return false;
  }

  const relativeExport = importedRelativeExport(analyzer, appBinding.defs[0]);

  if (relativeExport && relativeExport.exports.apps.has(relativeExport.name)) {
    return true;
  }

  const init = singleVariableInitializer(appBinding);

  return (
    init !== undefined &&
    isHonoAppExpression(analyzer, init, ownerClassNode, nextVisited)
  );
};

const isDestructuredHonoFetch = (
  analyzer: HonoAnalyzer,
  fetchBinding: ScopeVariable,
  ownerClassNode: AstNode | undefined
): boolean => {
  const init = singleVariableInitializer(fetchBinding);
  const declarator = fetchBinding.defs[0]?.node;

  if (
    !init ||
    declarator?.id?.type !== 'ObjectPattern' ||
    !isHonoAppExpression(analyzer, init, ownerClassNode)
  ) {
    return false;
  }

  return (declarator.id.properties ?? []).some((prop) => {
    if (prop.type !== 'Property' || propertyName(prop.key) !== 'fetch') {
      return false;
    }

    const propertyValue = nodeValue(prop.value);

    const binding =
      propertyValue?.type === 'AssignmentPattern'
        ? propertyValue.left
        : propertyValue;

    return binding?.type === 'Identifier' && binding.name === fetchBinding.name;
  });
};

const isHonoFetchReference = (
  analyzer: HonoAnalyzer,
  node: AstNode | null | undefined,
  ownerClassNode: AstNode | undefined,
  visitedNodes = new Set<AstNode>()
): boolean => {
  const target = unwrapNode(node);

  if (!target || visitedNodes.has(target)) {
    return false;
  }

  const nextVisited = new Set(visitedNodes);
  nextVisited.add(target);

  if (target.type === 'MemberExpression' && !target.computed) {
    return (
      propertyName(target.property) === 'fetch' &&
      isHonoAppExpression(analyzer, target.object, ownerClassNode)
    );
  }

  if (target.type === 'CallExpression') {
    const parts = memberCallParts(target);

    return (
      parts?.property === 'bind' &&
      isHonoFetchReference(analyzer, parts.object, ownerClassNode, nextVisited)
    );
  }

  if (target.type !== 'Identifier') {
    return false;
  }

  const fetchBinding = resolveVariable(analyzer.context, target);

  if (!fetchBinding) {
    return false;
  }

  if (isDestructuredHonoFetch(analyzer, fetchBinding, ownerClassNode)) {
    return true;
  }

  const init = singleVariableInitializer(fetchBinding);

  return (
    init !== undefined &&
    isHonoFetchReference(analyzer, init, ownerClassNode, nextVisited)
  );
};

const isRequestExpression = (
  context: RuleContext<'requireHonoFetch'>,
  node: AstNode | null | undefined,
  requestVars: Set<ScopeVariable>
): boolean => {
  const target = unwrapNode(node);

  if (!target) {
    return false;
  }

  if (target.type === 'Identifier') {
    const requestBinding = resolveVariable(context, target);

    return requestBinding !== undefined && requestVars.has(requestBinding);
  }

  if (target.type === 'CallExpression') {
    const parts = memberCallParts(target);

    return (
      parts?.property === 'clone' &&
      isRequestExpression(context, parts.object, requestVars)
    );
  }

  if (target.type === 'NewExpression') {
    return (
      isUnshadowedGlobal(context, target.callee, 'Request') &&
      isRequestExpression(context, target.arguments?.[0], requestVars)
    );
  }

  return false;
};

const isResponseDerivedFromVar = (
  context: RuleContext<'requireHonoFetch'>,
  node: AstNode | null | undefined,
  responseVars: Set<ScopeVariable>
): boolean => {
  const target = unwrapAwait(node);

  if (!target) {
    return false;
  }

  if (target.type === 'Identifier') {
    const responseBinding = resolveVariable(context, target);

    return responseBinding !== undefined && responseVars.has(responseBinding);
  }

  if (
    target.type !== 'NewExpression' ||
    !isUnshadowedGlobal(context, target.callee, 'Response')
  ) {
    return false;
  }

  const firstArg = unwrapNode(target.arguments?.[0]);

  if (firstArg?.type !== 'MemberExpression' || firstArg.computed) {
    return false;
  }

  const objectBinding = resolveVariable(context, unwrapNode(firstArg.object));

  return objectBinding !== undefined && responseVars.has(objectBinding);
};

const extractInboundRequestParams = (
  context: RuleContext<'requireHonoFetch'>,
  fnNode: AstNode
): InboundRequestParams => {
  const firstParam = fnNode.params?.[0];
  const requestVars = new Set<ScopeVariable>();

  if (!firstParam) {
    return { requestVars, restParamVar: undefined };
  }

  const binding = parameterBindingNode(firstParam);

  if (binding?.type !== 'Identifier') {
    return { requestVars, restParamVar: undefined };
  }

  const paramBinding = declaredVariableByName(context, fnNode, binding.name);

  if (firstParam.type === 'RestElement') {
    return { requestVars, restParamVar: paramBinding };
  }

  if (paramBinding) {
    requestVars.add(paramBinding);
  }

  return { requestVars, restParamVar: undefined };
};

const addDerivedRequestVars = (
  context: RuleContext<'requireHonoFetch'>,
  declarators: AstNode[],
  requestVars: Set<ScopeVariable>
) => {
  let addedRequestVar = true;

  while (addedRequestVar) {
    addedRequestVar = false;

    for (const decl of declarators) {
      if (decl.id?.type !== 'Identifier') {
        continue;
      }

      const requestBinding = declaredVariableByName(
        context,
        decl,
        decl.id.name
      );

      if (!requestBinding || requestVars.has(requestBinding)) {
        continue;
      }

      const init = singleVariableInitializer(requestBinding);

      if (init && isRequestExpression(context, init, requestVars)) {
        requestVars.add(requestBinding);
        addedRequestVar = true;
      }
    }
  }
};

const collectHonoResponseVars = (
  context: RuleContext<'requireHonoFetch'>,
  declarators: AstNode[],
  isValidDelegationCall: (expr: AstNode | null | undefined) => boolean
): Set<ScopeVariable> => {
  const honoResponseVars = new Set<ScopeVariable>();

  for (const decl of declarators) {
    if (decl.id?.type !== 'Identifier') {
      continue;
    }

    const responseBinding = declaredVariableByName(context, decl, decl.id.name);

    const init = responseBinding
      ? singleVariableInitializer(responseBinding)
      : undefined;

    if (responseBinding && init && isValidDelegationCall(init)) {
      honoResponseVars.add(responseBinding);
    }
  }

  return honoResponseVars;
};

const blockReturnsOnlyHonoDelegation = (
  context: RuleContext<'requireHonoFetch'>,
  fnNode: AstNode,
  bodyBlock: AstNode,
  honoResponseVars: Set<ScopeVariable>,
  isValidDelegationCall: (expr: AstNode | null | undefined) => boolean
): boolean => {
  const isValidReturn = (returnNode: AstNode): boolean =>
    isValidDelegationCall(returnNode.argument) ||
    isResponseDerivedFromVar(context, returnNode.argument, honoResponseVars);

  const blockHasValidDelegation = (block: AstNode | undefined): boolean => {
    let hasDelegation = false;

    walkDirectStatements(block, (stmt) => {
      if (hasDelegation) {
        return;
      }

      if (stmt.type === 'ReturnStatement' && isValidReturn(stmt)) {
        hasDelegation = true;

        return;
      }

      if (
        stmt.type === 'VariableDeclarator' &&
        stmt.id?.type === 'Identifier'
      ) {
        const trackedBinding = declaredVariableByName(
          context,
          stmt,
          stmt.id.name
        );

        if (trackedBinding && honoResponseVars.has(trackedBinding)) {
          hasDelegation = true;
        }
      }
    });

    return hasDelegation;
  };

  const isInsideGuardedCatch = (returnNode: AstNode): boolean => {
    let current = returnNode.parent;

    while (current && current !== fnNode) {
      if (
        current.type === 'CatchClause' &&
        current.parent?.type === 'TryStatement' &&
        blockHasValidDelegation(current.parent.block)
      ) {
        return true;
      }

      current = current.parent;
    }

    return false;
  };

  const returns: ReturnRecord[] = [];

  walkDirectStatements(bodyBlock, (stmt) => {
    if (stmt.type === 'ReturnStatement') {
      returns.push({
        inGuardedCatch: isInsideGuardedCatch(stmt),
        node: stmt,
      });
    }
  });

  const primaryReturns = returns.filter((entry) => !entry.inGuardedCatch);

  return (
    primaryReturns.length > 0 &&
    primaryReturns.every((entry) => isValidReturn(entry.node))
  );
};

const functionDelegatesToHono = (
  analyzer: HonoAnalyzer,
  fnNode: AstNode,
  ownerClassNode: AstNode | undefined,
  visitedFunctions = new Set<AstNode>()
): boolean => {
  if (
    visitedFunctions.has(fnNode) ||
    !fnNode.body ||
    Array.isArray(fnNode.body)
  ) {
    return false;
  }

  const nextVisited = new Set(visitedFunctions);
  nextVisited.add(fnNode);

  const { requestVars, restParamVar } = extractInboundRequestParams(
    analyzer.context,
    fnNode
  );

  if (requestVars.size === 0 && !restParamVar) {
    return false;
  }

  const forwardsRequest = (callNode: AstNode): boolean => {
    const firstArg = callNode.arguments?.[0];

    if (!firstArg) {
      return false;
    }

    if (firstArg.type === 'SpreadElement' && restParamVar) {
      return (
        resolveVariable(analyzer.context, unwrapNode(firstArg.argument)) ===
        restParamVar
      );
    }

    return isRequestExpression(analyzer.context, firstArg, requestVars);
  };

  const isValidDelegationCall = (expr: AstNode | null | undefined): boolean => {
    const target = unwrapAwait(expr);

    if (target?.type !== 'CallExpression' || !forwardsRequest(target)) {
      return false;
    }

    if (isHonoFetchReference(analyzer, target.callee, ownerClassNode)) {
      return true;
    }

    const helperFn = referencedFunction(analyzer.context, target.callee);

    return (
      helperFn !== undefined &&
      functionDelegatesToHono(analyzer, helperFn, ownerClassNode, nextVisited)
    );
  };

  if (fnNode.body.type !== 'BlockStatement') {
    return isValidDelegationCall(fnNode.body);
  }

  const declarators: AstNode[] = [];

  walkDirectStatements(fnNode.body, (stmt) => {
    if (stmt.type === 'VariableDeclarator') {
      declarators.push(stmt);
    }
  });

  addDerivedRequestVars(analyzer.context, declarators, requestVars);

  const honoResponseVars = collectHonoResponseVars(
    analyzer.context,
    declarators,
    isValidDelegationCall
  );

  return blockReturnsOnlyHonoDelegation(
    analyzer.context,
    fnNode,
    fnNode.body,
    honoResponseVars,
    isValidDelegationCall
  );
};

const isValidFetchHandler = (
  analyzer: HonoAnalyzer,
  handlerNode: AstNode | null | undefined,
  ownerClassNode: AstNode | undefined
): boolean => {
  const target = unwrapNode(handlerNode);

  if (!target) {
    return false;
  }

  if (isHonoFetchReference(analyzer, target, ownerClassNode)) {
    return true;
  }

  if (functionTypes.has(target.type)) {
    return functionDelegatesToHono(analyzer, target, ownerClassNode);
  }

  if (target.type === 'Identifier') {
    const fn = referencedFunction(analyzer.context, target);

    return (
      fn !== undefined && functionDelegatesToHono(analyzer, fn, ownerClassNode)
    );
  }

  return false;
};

const checkHandlerObject = (
  analyzer: HonoAnalyzer,
  objectNode: AstNode,
  reportFetch: (node: AstNode) => void
) => {
  let fetchProperty: AstNode | undefined;

  for (const prop of objectNode.properties ?? []) {
    if (prop.type === 'SpreadElement') {
      if (isHonoAppExpression(analyzer, prop.argument, undefined)) {
        fetchProperty = undefined;
      }

      continue;
    }

    if (
      prop.type === 'Property' &&
      !prop.computed &&
      propertyName(prop.key) === 'fetch'
    ) {
      fetchProperty = prop;
    }
  }

  if (!fetchProperty) {
    return;
  }

  const handlerNode = unwrapNode(nodeValue(fetchProperty.value));

  if (
    !handlerNode ||
    (handlerNode.type === 'Identifier' && handlerNode.name === 'undefined')
  ) {
    return;
  }

  if (!isValidFetchHandler(analyzer, handlerNode, undefined)) {
    reportFetch(fetchProperty);
  }
};

const checkWorkerEntrypointClass = (
  analyzer: HonoAnalyzer,
  classNode: AstNode | undefined,
  reportFetch: (node: AstNode) => void
) => {
  if (
    !classNode ||
    classNode.abstract === true ||
    !extendsCloudflareClass(analyzer.context, classNode, 'WorkerEntrypoint')
  ) {
    return;
  }

  for (const member of bodyMembers(classNode)) {
    if (member.static) {
      continue;
    }

    const isFetchMethod =
      member.type === 'MethodDefinition' &&
      member.kind === 'method' &&
      !member.computed &&
      propertyName(member.key) === 'fetch';

    const isFetchField =
      member.type === 'PropertyDefinition' &&
      !member.computed &&
      propertyName(member.key) === 'fetch';

    if (!isFetchMethod && !isFetchField) {
      continue;
    }

    const memberHandler = nodeValue(member.value);

    if (
      !memberHandler ||
      !isValidFetchHandler(analyzer, memberHandler, classNode)
    ) {
      reportFetch(member);
    }
  }
};

const checkFactoryReturns = (
  analyzer: HonoAnalyzer,
  callNode: AstNode,
  reportFetch: (node: AstNode) => void
) => {
  const fn = referencedFunction(analyzer.context, callNode.callee);

  if (!fn?.body || Array.isArray(fn.body)) {
    return;
  }

  if (fn.body.type !== 'BlockStatement') {
    const returned = unwrapNode(fn.body);

    if (returned?.type === 'ObjectExpression') {
      checkHandlerObject(analyzer, returned, reportFetch);
    }

    return;
  }

  walkDirectStatements(fn.body, (stmt) => {
    if (stmt.type !== 'ReturnStatement') {
      return;
    }

    const returned = resolveLocalValue(analyzer.context, stmt.argument);

    if (returned?.type === 'ObjectExpression') {
      checkHandlerObject(analyzer, returned, reportFetch);
    }
  });
};

const checkDefaultExportTarget = (
  analyzer: HonoAnalyzer,
  target: AstNode | null | undefined,
  reportFetch: (node: AstNode) => void
) => {
  const node = unwrapNode(target);

  if (!node || isHonoAppExpression(analyzer, node, undefined)) {
    return;
  }

  if (node.type === 'ObjectExpression') {
    checkHandlerObject(analyzer, node, reportFetch);

    return;
  }

  if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
    checkWorkerEntrypointClass(analyzer, node, reportFetch);

    return;
  }

  if (node.type === 'CallExpression') {
    checkFactoryReturns(analyzer, node, reportFetch);

    return;
  }

  if (node.type !== 'Identifier') {
    return;
  }

  const declaredClass = resolveDeclaredClass(analyzer.context, node);

  if (declaredClass) {
    checkWorkerEntrypointClass(analyzer, declaredClass, reportFetch);

    return;
  }

  const resolved = resolveLocalValue(analyzer.context, node);

  if (resolved && resolved.type !== 'Identifier') {
    checkDefaultExportTarget(analyzer, resolved, reportFetch);
  }
};

export const requireHonoRule = {
  meta: {
    type: 'suggestion' as const,
    docs: {
      category: 'opinionated-cf',
      description:
        'Require Worker HTTP entrypoints to route inbound fetch requests through Hono.',
    },
    schema: [],
    messages: {
      requireHonoFetch:
        'Worker HTTP entrypoint must route inbound fetch requests through a Hono app (for example, export a Hono instance directly or delegate fetch to app.fetch).',
    },
  },
  create(context: RuleContext<'requireHonoFetch'>) {
    const rawFilename = context.physicalFilename ?? context.filename;
    const filePath = rawFilename ? canonicalPath(rawFilename) : undefined;

    if (!shouldInspectFile(context, filePath)) {
      return {};
    }

    const reportedNodes = new WeakSet<AstNode>();
    const relativeExportsCache = new Map<string, ExportedHonoSymbols>();

    const reportFetch = (node: AstNode) => {
      if (reportedNodes.has(node)) {
        return;
      }

      reportedNodes.add(node);
      context.report({ node, messageId: 'requireHonoFetch' });
    };

    const analyzer: HonoAnalyzer = {
      context,
      relativeHonoExports(specifier) {
        if (!filePath || !isRelativeSpecifier(specifier)) {
          return emptyHonoSymbols();
        }

        const target = resolve(dirname(filePath), specifier);
        const cached = relativeExportsCache.get(target);

        if (cached) {
          return cached;
        }

        const honoExports = exportedHonoSymbolsInFile(target);
        relativeExportsCache.set(target, honoExports);

        return honoExports;
      },
    };

    return {
      ExportDefaultDeclaration(node: AstNode) {
        checkDefaultExportTarget(analyzer, node.declaration, reportFetch);
      },
      ExportNamedDeclaration(node: AstNode) {
        if (node.exportKind === 'type') {
          return;
        }

        const decl = node.declaration;

        if (decl?.type === 'ClassDeclaration') {
          checkWorkerEntrypointClass(analyzer, decl, reportFetch);

          return;
        }

        if (decl?.type === 'VariableDeclaration') {
          for (const declarator of decl.declarations ?? []) {
            const init = unwrapNode(declarator.init);

            if (init?.type === 'ClassExpression') {
              checkWorkerEntrypointClass(analyzer, init, reportFetch);
            }
          }

          return;
        }

        if (node.source) {
          return;
        }

        for (const spec of node.specifiers ?? []) {
          if (spec.exportKind === 'type') {
            continue;
          }

          const exportName =
            propertyName(spec.exported) ?? propertyName(spec.local);

          if (exportName === 'default') {
            checkDefaultExportTarget(analyzer, spec.local, reportFetch);
          } else {
            checkWorkerEntrypointClass(
              analyzer,
              resolveDeclaredClass(context, spec.local),
              reportFetch
            );
          }
        }
      },
    };
  },
};
