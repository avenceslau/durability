import {
  isUnshadowedGlobal,
  memberCallParts,
  propertyName,
  resolveVariable,
  unwrapNode,
  type AstNode,
  type ScopeContext,
} from '../../ast.ts';

const cryptoRandomMethods = new Set([
  'getRandomValues',
  'randomBytes',
  'randomFill',
  'randomFillSync',
  'randomInt',
  'randomUUID',
]);

const nodeCryptoModules = new Set(['crypto', 'node:crypto']);

const uuidGeneratorExports = new Set([
  'v1',
  'v4',
  'v6',
  'v7',
  'uuidv1',
  'uuidv4',
  'uuidv6',
  'uuidv7',
]);

const globalNondeterministicMethods: readonly (readonly [string, string])[] = [
  ['Date', 'now'],
  ['Math', 'random'],
  ['performance', 'now'],
];

const importedRandomLabel = (
  context: ScopeContext,
  node: AstNode | null | undefined
): string | undefined => {
  const target = unwrapNode(node);

  if (target?.type !== 'Identifier') {
    return undefined;
  }

  const definition = resolveVariable(context, target)?.defs[0];

  if (definition?.type !== 'ImportBinding') {
    return undefined;
  }

  const source = propertyName(definition.node.parent?.source);

  const importedName =
    definition.node.type === 'ImportSpecifier'
      ? propertyName(definition.node.imported)
      : undefined;

  if (
    source !== undefined &&
    nodeCryptoModules.has(source) &&
    importedName !== undefined &&
    cryptoRandomMethods.has(importedName)
  ) {
    return `${importedName}()`;
  }

  if (
    source === 'uuid' &&
    importedName !== undefined &&
    uuidGeneratorExports.has(importedName)
  ) {
    return `${importedName}()`;
  }

  if (source === 'nanoid' && importedName === 'nanoid') {
    return 'nanoid()';
  }

  return undefined;
};

export const nondeterministicApiLabel = (
  context: ScopeContext,
  node: AstNode | null | undefined
): string | undefined => {
  const target = unwrapNode(node);

  if (!target) {
    return undefined;
  }

  if (target.type === 'NewExpression') {
    return isUnshadowedGlobal(context, target.callee, 'Date') &&
      (target.arguments?.length ?? 0) === 0
      ? 'new Date()'
      : undefined;
  }

  if (target.type !== 'CallExpression') {
    return undefined;
  }

  if (isUnshadowedGlobal(context, target.callee, 'Date')) {
    return 'Date()';
  }

  const importedLabel = importedRandomLabel(context, target.callee);

  if (importedLabel) {
    return importedLabel;
  }

  const parts = memberCallParts(target);

  if (!parts) {
    return undefined;
  }

  const matchedGlobalMethod = globalNondeterministicMethods.find(
    ([globalName, methodName]) =>
      parts.property === methodName &&
      isUnshadowedGlobal(context, parts.object, globalName)
  );

  if (matchedGlobalMethod) {
    return `${matchedGlobalMethod[0]}.${matchedGlobalMethod[1]}()`;
  }

  if (
    cryptoRandomMethods.has(parts.property) &&
    isUnshadowedGlobal(context, parts.object, 'crypto')
  ) {
    return `crypto.${parts.property}()`;
  }

  if (parts.object?.type === 'MemberExpression' && !parts.object.computed) {
    const isTemporalNow =
      propertyName(parts.object.property) === 'Now' &&
      isUnshadowedGlobal(context, parts.object.object, 'Temporal');

    if (isTemporalNow) {
      return `Temporal.Now.${parts.property}()`;
    }
  }

  return undefined;
};
