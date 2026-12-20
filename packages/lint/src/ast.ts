export type TemplateElementValue = { cooked?: string | null; raw?: string };

export type AstNode = {
  type: string;
  abstract?: boolean;
  alternate?: AstNode | null;
  argument?: AstNode;
  arguments?: AstNode[];
  async?: boolean;
  await?: boolean;
  block?: AstNode;
  body?: AstNode | AstNode[];
  callee?: AstNode;
  cases?: AstNode[];
  computed?: boolean;
  consequent?: AstNode | AstNode[];
  declaration?: AstNode | null;
  declarations?: AstNode[];
  elementType?: AstNode;
  elements?: (AstNode | null)[];
  exportKind?: string;
  exported?: AstNode;
  expression?: AstNode;
  expressions?: AstNode[];
  finalizer?: AstNode;
  handler?: AstNode;
  id?: AstNode;
  importKind?: string;
  imported?: AstNode;
  init?: AstNode;
  key?: AstNode;
  kind?: string;
  left?: AstNode;
  local?: AstNode;
  name?: string;
  object?: AstNode;
  operator?: string;
  params?: AstNode[];
  parent?: AstNode;
  prefix?: boolean;
  properties?: AstNode[];
  property?: AstNode;
  quasi?: AstNode;
  quasis?: AstNode[];
  range?: [number, number];
  returnType?: AstNode;
  right?: AstNode;
  source?: AstNode;
  specifiers?: AstNode[];
  static?: boolean;
  superClass?: AstNode | null;
  tag?: AstNode;
  test?: AstNode;
  typeAnnotation?: AstNode;
  typeArguments?: AstNode | null;
  typeName?: AstNode;
  value?: string | number | boolean | null | AstNode | TemplateElementValue;
};

export type ScopeVariable = {
  name?: string;
  defs: { node: AstNode; type: string }[];
  references: {
    identifier?: AstNode;
    init?: boolean;
    isRead?: () => boolean;
    isReadWrite: () => boolean;
    isWrite: () => boolean;
    writeExpr: AstNode | null;
  }[];
};

export type Scope = {
  set: Map<string, ScopeVariable>;
  upper: Scope | null;
};

export type RuleDiagnostic<MessageId extends string = string> = {
  node: AstNode;
  messageId: MessageId;
  data?: Record<string, string>;
};

export type ScopeContext = {
  sourceCode: {
    ast?: AstNode;
    getDeclaredVariables: (node: AstNode) => ScopeVariable[];
    getScope: (node: AstNode) => Scope;
  };
};

export type RuleContext<
  MessageId extends string = string,
  Option = never,
> = ScopeContext & {
  cwd?: string;
  filename?: string;
  options?: readonly Option[];
  physicalFilename?: string;
  report: (input: RuleDiagnostic<MessageId>) => void;
};

export const functionTypes = new Set([
  'ArrowFunctionExpression',
  'FunctionDeclaration',
  'FunctionExpression',
]);

export const transparentWrappers = new Set([
  'ChainExpression',
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSInstantiationExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
]);

export const isStringLiteral = (
  node: AstNode | null | undefined
): node is AstNode & { value: string } =>
  (node?.type === 'Literal' || node?.type === 'StringLiteral') &&
  typeof node.value === 'string';

export const isNumberLiteral = (
  node: AstNode | null | undefined
): node is AstNode & { value: number } =>
  (node?.type === 'Literal' || node?.type === 'NumericLiteral') &&
  typeof node.value === 'number';

export const isBooleanLiteral = (
  node: AstNode | null | undefined
): node is AstNode & { value: boolean } =>
  (node?.type === 'Literal' || node?.type === 'BooleanLiteral') &&
  typeof node.value === 'boolean';

export const isAstNode = (candidate: AstNode['value']): candidate is AstNode =>
  typeof candidate === 'object' && candidate !== null && 'type' in candidate;

export const nodeValue = (candidate: AstNode['value']): AstNode | undefined =>
  isAstNode(candidate) ? candidate : undefined;

export const unwrapNode = (
  node: AstNode | null | undefined
): AstNode | undefined => {
  let current = node ?? undefined;

  while (current && transparentWrappers.has(current.type)) {
    current = current.expression;
  }

  return current;
};

export const unwrappedParent = (node: AstNode) => {
  let current = node;

  while (current.parent && transparentWrappers.has(current.parent.type)) {
    current = current.parent;
  }

  return { child: current, parent: current.parent };
};

export const propertyName = (
  node: AstNode | null | undefined
): string | undefined => {
  if (!node) {
    return undefined;
  }

  if (node.type === 'Identifier' || node.type === 'PrivateIdentifier') {
    return node.name;
  }

  if (isStringLiteral(node)) {
    return node.value;
  }

  return undefined;
};

export const bodyMembers = (node: AstNode | null | undefined): AstNode[] => {
  if (!node?.body || Array.isArray(node.body)) {
    return [];
  }

  return Array.isArray(node.body.body) ? node.body.body : [];
};

export const resolveVariable = (
  context: ScopeContext,
  node: AstNode | null | undefined
): ScopeVariable | undefined => {
  if (node?.type !== 'Identifier' || !node.name) {
    return undefined;
  }

  let scope: Scope | null = context.sourceCode.getScope(node);

  while (scope) {
    const variable = scope.set.get(node.name);

    if (variable) {
      return variable;
    }

    scope = scope.upper;
  }

  return undefined;
};

export const enclosingClass = (node: AstNode): AstNode | undefined => {
  let current = node.parent;

  while (
    current &&
    current.type !== 'ClassDeclaration' &&
    current.type !== 'ClassExpression'
  ) {
    current = current.parent;
  }

  return current;
};

export const enclosingFunction = (node: AstNode): AstNode | undefined => {
  let current = node.parent;

  while (current && !functionTypes.has(current.type)) {
    current = current.parent;
  }

  return current;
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

export const isAncestor = (ancestor: AstNode, node: AstNode): boolean => {
  let current = node.parent;

  while (current) {
    if (current === ancestor) {
      return true;
    }

    current = current.parent;
  }

  return false;
};

const classMethodCache = new WeakMap<AstNode, Map<string, AstNode>>();

export const classMethods = (classNode: AstNode): Map<string, AstNode> => {
  const cached = classMethodCache.get(classNode);

  if (cached) {
    return cached;
  }

  const methods = new Map<string, AstNode>();

  for (const member of bodyMembers(classNode)) {
    const name = propertyName(member.key);
    const memberNode = nodeValue(member.value);

    const isMethod =
      (member.type === 'MethodDefinition' && member.kind === 'method') ||
      (member.type === 'PropertyDefinition' &&
        memberNode !== undefined &&
        functionTypes.has(memberNode.type));

    if (
      isMethod &&
      !member.static &&
      name !== undefined &&
      memberNode !== undefined
    ) {
      methods.set(name, memberNode);
    }
  }

  classMethodCache.set(classNode, methods);

  return methods;
};

export const thisIsInstance = (node: AstNode): boolean => {
  let current = node.parent;

  while (current) {
    if (
      current.type === 'MethodDefinition' ||
      current.type === 'PropertyDefinition'
    ) {
      return current.static !== true;
    }

    const hasOwnThis =
      current.type === 'StaticBlock' ||
      current.type === 'FunctionDeclaration' ||
      (current.type === 'FunctionExpression' &&
        current.parent?.type !== 'MethodDefinition' &&
        current.parent?.type !== 'PropertyDefinition');

    if (hasOwnThis) {
      return false;
    }

    current = current.parent;
  }

  return false;
};

export const referencedFunction = (
  context: ScopeContext,
  node: AstNode | null | undefined
): AstNode | undefined => {
  const target = unwrapNode(node);

  if (
    target?.type === 'MemberExpression' &&
    target.object?.type === 'ThisExpression'
  ) {
    const classNode = enclosingClass(target);
    const name = target.computed ? undefined : propertyName(target.property);

    return classNode && name !== undefined && thisIsInstance(target)
      ? classMethods(classNode).get(name)
      : undefined;
  }

  const definition = resolveVariable(context, target)?.defs[0];

  if (definition?.node.type === 'FunctionDeclaration') {
    return definition.node;
  }

  const init =
    definition?.type === 'Variable'
      ? unwrapNode(definition.node.init)
      : undefined;

  return init && functionTypes.has(init.type) ? init : undefined;
};

const isCloudflareNamespaceImport = (
  context: ScopeContext,
  objectNode: AstNode | null | undefined,
  propertyNode: AstNode | null | undefined,
  expectedExport: string
): boolean => {
  const variable = resolveVariable(context, objectNode);
  const definition = variable?.defs[0];
  const source = propertyName(definition?.node.parent?.source);

  return (
    definition?.type === 'ImportBinding' &&
    definition.node.type === 'ImportNamespaceSpecifier' &&
    source === 'cloudflare:workers' &&
    propertyName(propertyNode) === expectedExport
  );
};

export const isCloudflareImport = (
  context: ScopeContext,
  node: AstNode | null | undefined,
  expectedExport: string
): boolean => {
  const target = unwrapNode(node);

  if (!target) {
    return false;
  }

  if (target.type === 'MemberExpression' && !target.computed) {
    return isCloudflareNamespaceImport(
      context,
      target.object,
      target.property,
      expectedExport
    );
  }

  if (target.type !== 'Identifier') {
    return false;
  }

  const variable = resolveVariable(context, target);

  if (!variable || variable.defs.length === 0) {
    return target.name === expectedExport;
  }

  const definition = variable.defs[0];

  if (definition?.type !== 'ImportBinding') {
    return false;
  }

  const source = propertyName(definition.node.parent?.source);

  return (
    source === 'cloudflare:workers' &&
    definition.node.type === 'ImportSpecifier' &&
    propertyName(definition.node.imported) === expectedExport
  );
};

export const extendsCloudflareClass = (
  context: ScopeContext,
  classNode: AstNode | null | undefined,
  expectedBase: string,
  visited = new Set<AstNode>()
): boolean => {
  if (
    !classNode ||
    (classNode.type !== 'ClassDeclaration' &&
      classNode.type !== 'ClassExpression') ||
    visited.has(classNode)
  ) {
    return false;
  }

  visited.add(classNode);

  const superClass = unwrapNode(classNode.superClass);

  if (!superClass) {
    return false;
  }

  if (isCloudflareImport(context, superClass, expectedBase)) {
    return true;
  }

  if (superClass.type !== 'Identifier') {
    return false;
  }

  const variable = resolveVariable(context, superClass);
  const definition = variable?.defs[0];

  if (!definition) {
    return false;
  }

  if (definition.node.type === 'ClassDeclaration') {
    return extendsCloudflareClass(
      context,
      definition.node,
      expectedBase,
      visited
    );
  }

  if (definition.type === 'Variable') {
    return extendsCloudflareClass(
      context,
      unwrapNode(definition.node.init),
      expectedBase,
      visited
    );
  }

  return false;
};

export const typeNameMatches = (
  context: ScopeContext,
  typeAnnotation: AstNode | null | undefined,
  expectedName: string,
  isCloudflareImportRequired = false
): boolean => {
  const annotation =
    typeAnnotation?.type === 'TSTypeAnnotation'
      ? typeAnnotation.typeAnnotation
      : typeAnnotation;

  if (!annotation || annotation.type !== 'TSTypeReference') {
    return false;
  }

  const typeName = annotation.typeName;

  if (!typeName) {
    return false;
  }

  if (typeName.type === 'TSQualifiedName') {
    if (!isCloudflareImportRequired) {
      return propertyName(typeName.right) === expectedName;
    }

    return (
      typeName.left?.type === 'Identifier' &&
      isCloudflareNamespaceImport(
        context,
        typeName.left,
        typeName.right,
        expectedName
      )
    );
  }

  if (typeName.type !== 'Identifier') {
    return false;
  }

  if (isCloudflareImportRequired) {
    return isCloudflareImport(context, typeName, expectedName);
  }

  const variable = resolveVariable(context, typeName);

  return (
    (!variable || variable.defs.length === 0) && typeName.name === expectedName
  );
};

export const parameterBindingNode = (
  parameter: AstNode | undefined
): AstNode | undefined => {
  if (parameter?.type === 'AssignmentPattern') {
    return parameter.left;
  }

  if (parameter?.type === 'RestElement') {
    return parameter.argument;
  }

  return parameter;
};

export const declaredVariableByName = (
  context: ScopeContext,
  node: AstNode,
  name: string | undefined
): ScopeVariable | undefined =>
  name
    ? context.sourceCode
        .getDeclaredVariables(node)
        .find((variable) => variable.name === name)
    : undefined;

export const singleVariableInitializer = (
  variable: ScopeVariable | undefined
): AstNode | undefined => {
  if (!variable || variable.defs.length !== 1) {
    return undefined;
  }

  const definition = variable.defs[0];

  if (definition?.type !== 'Variable') {
    return undefined;
  }

  const hasReassignment = variable.references.some(
    (reference) => reference.isWrite() && !reference.init
  );

  if (hasReassignment) {
    return undefined;
  }

  return unwrapNode(definition.node.init);
};

export const resolveLocalValue = (
  context: ScopeContext,
  node: AstNode | null | undefined,
  seen = new Set<ScopeVariable>()
): AstNode | undefined => {
  const target = unwrapNode(node);

  if (!target) {
    return undefined;
  }

  if (target.type !== 'Identifier') {
    return target;
  }

  const variable = resolveVariable(context, target);

  if (!variable || seen.has(variable)) {
    return target;
  }

  const init = singleVariableInitializer(variable);

  if (!init) {
    return target;
  }

  const nextSeen = new Set(seen);
  nextSeen.add(variable);

  return resolveLocalValue(context, init, nextSeen);
};
