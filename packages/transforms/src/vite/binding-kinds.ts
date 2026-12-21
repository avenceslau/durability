import {
  resolveBinding,
  type Binding,
  type Scope,
  type ScopeIndex,
} from './scopes.js';
import {
  bindingIdentifiers,
  identifierName,
  isIdentifier,
  isStringLiteral,
  memberExpressionTypes,
  propertyName,
  syntaxNode,
  unwrapExpression,
  type SyntaxNode,
} from './syntax.js';
import type { WranglerBindings } from './wrangler.js';

type ConfiguredBindingKind = 'namespace' | 'stub';

function isEnvRoot(
  scopes: ScopeIndex,
  expression: SyntaxNode | undefined,
  scope: Scope
): boolean {
  const node = unwrapExpression(expression);

  if (!node) {
    return false;
  }

  if (isIdentifier(node)) {
    return (
      resolveBinding(scopes.nodeScopes.get(node) ?? scope, node.name)?.kind ===
      'env'
    );
  }

  let trustsThisEnv = false;

  for (
    let current: Scope | undefined = scope;
    current;
    current = current.parent
  ) {
    if (current.trustedThisEnv === true) {
      trustsThisEnv = true;
      break;
    }
  }

  return (
    trustsThisEnv &&
    memberExpressionTypes.has(node.type) &&
    propertyName(node) === 'env' &&
    unwrapExpression(syntaxNode(node.object))?.type === 'ThisExpression'
  );
}

function kindOfEnvProperty(
  bindings: WranglerBindings,
  name: string | null | undefined
): ConfiguredBindingKind | null {
  if (!name) {
    return null;
  }

  if (bindings.durableObjectBindingNames.has(name)) {
    return 'namespace';
  }

  return bindings.stubBindingNames.has(name) ? 'stub' : null;
}

/**
 * Whether an expression is a configured Durable Object namespace or another
 * wrapped binding: either `env.NAME` or a local name known to hold one.
 */
export function configuredBindingKind(
  scopes: ScopeIndex,
  bindings: WranglerBindings,
  expression: SyntaxNode | undefined,
  scope: Scope
): ConfiguredBindingKind | undefined {
  const node = unwrapExpression(expression);

  if (!node) {
    return undefined;
  }

  if (isIdentifier(node)) {
    const binding = resolveBinding(
      scopes.nodeScopes.get(node) ?? scope,
      node.name
    );

    return binding?.kind === 'namespace' || binding?.kind === 'stub'
      ? binding.kind
      : undefined;
  }

  if (
    !memberExpressionTypes.has(node.type) ||
    !isEnvRoot(scopes, syntaxNode(node.object), scope)
  ) {
    return undefined;
  }

  return kindOfEnvProperty(bindings, propertyName(node)) ?? undefined;
}

export function configuredBindingName(
  scopes: ScopeIndex,
  expression: SyntaxNode | undefined,
  scope: Scope
): string | undefined {
  const node = unwrapExpression(expression);

  if (isIdentifier(node)) {
    return resolveBinding(scopes.nodeScopes.get(node) ?? scope, node.name)
      ?.bindingName;
  }

  if (
    node &&
    memberExpressionTypes.has(node.type) &&
    isEnvRoot(scopes, syntaxNode(node.object), scope)
  ) {
    return propertyName(node);
  }

  return undefined;
}

function setKind(
  binding: Binding | undefined,
  kind: ConfiguredBindingKind | null | undefined,
  wrapReferences: boolean,
  bindingName?: string | null
): boolean {
  const resolvedName = bindingName ?? undefined;

  if (
    !binding ||
    !kind ||
    (binding.kind === kind && binding.bindingName === resolvedName)
  ) {
    return false;
  }

  binding.kind = kind;
  binding.wrapReferences = wrapReferences;

  if (resolvedName !== undefined) {
    binding.bindingName = resolvedName;
  } else {
    delete binding.bindingName;
  }

  return true;
}

function destructuredPropertyName(property: SyntaxNode): string | null {
  const key = syntaxNode(property.key);
  const literal = isStringLiteral(key) ? key.value : null;

  return property.computed === true
    ? literal
    : (identifierName(key) ?? literal);
}

/** Marks the names in `const { NAME } = env` that hold configured bindings. */
function markDestructuredBindings(
  bindings: WranglerBindings,
  pattern: SyntaxNode,
  scope: Scope
): boolean {
  const properties = Array.isArray(pattern.properties)
    ? pattern.properties
    : [];

  let changed = false;

  for (const propertyValue of properties) {
    const property = syntaxNode(propertyValue);

    if (!property || property.type !== 'ObjectProperty') {
      continue;
    }

    const kind = kindOfEnvProperty(
      bindings,
      destructuredPropertyName(property)
    );

    const locals = bindingIdentifiers(syntaxNode(property.value));

    const localName =
      locals.length === 1 ? identifierName(locals[0]) : undefined;

    const binding = localName ? scope.bindings.get(localName) : undefined;

    if (
      setKind(
        binding,
        kind,
        kind === 'stub',
        destructuredPropertyName(property)
      )
    ) {
      changed = true;
    }
  }

  return changed;
}

function markDeclarator(
  scopes: ScopeIndex,
  bindings: WranglerBindings,
  declarator: SyntaxNode,
  scope: Scope
): boolean {
  const pattern = syntaxNode(declarator.id);

  if (!pattern) {
    return false;
  }

  if (pattern.type === 'Identifier') {
    const name = identifierName(pattern);
    const binding = name ? scope.bindings.get(name) : undefined;

    const kind = configuredBindingKind(
      scopes,
      bindings,
      syntaxNode(declarator.init),
      scope
    );

    return setKind(
      binding,
      kind,
      false,
      configuredBindingName(scopes, syntaxNode(declarator.init), scope)
    );
  }

  if (
    pattern.type === 'ObjectPattern' &&
    isEnvRoot(scopes, syntaxNode(declarator.init), scope)
  ) {
    return markDestructuredBindings(bindings, pattern, scope);
  }

  return false;
}

/**
 * Marks every `const` that holds a configured binding. A `const` may alias
 * another one declared later, so declarators are revisited until none changes.
 */
export function markConfiguredBindings(
  scopes: ScopeIndex,
  bindings: WranglerBindings
): void {
  for (let changed = true; changed; ) {
    changed = false;

    for (const { node, scope } of scopes.declarators) {
      if (markDeclarator(scopes, bindings, node, scope)) {
        changed = true;
      }
    }
  }
}
