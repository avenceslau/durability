import { readFileSync } from 'node:fs';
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
  canonicalPath,
  findNearestWranglerConfig,
  resolveModuleFile,
} from './wrangler.ts';

type ExportedHonoSymbols = {
  apps: Set<string>;
  classes: Set<string>;
  factories: Set<string>;
};

type FileHonoBindings = {
  classes: Set<string>;
  factories: Set<string>;
  namespaces: Set<string>;
  vars: Set<string>;
};

type AliasSpecifier = {
  exportedName: string;
  localName: string;
};

type ReturnRecord = {
  inGuardedCatch: boolean;
  node: AstNode;
};

type InboundRequestParams = {
  requestVars: Set<ScopeVariable>;
  restParamVar: ScopeVariable | undefined;
};

const honoFluentMethods = new Set([
  'all',
  'basePath',
  'delete',
  'get',
  'head',
  'mount',
  'notFound',
  'on',
  'onError',
  'options',
  'patch',
  'post',
  'put',
  'route',
  'use',
]);

const testFilePattern =
  /(?:^|[\\/])(?:__tests__|__mocks__|tests?)[\\/]|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

const isRelativeSpecifier = (
  specifier: string | undefined
): specifier is string =>
  specifier !== undefined &&
  (specifier.startsWith('./') || specifier.startsWith('../'));

const isHonoPackage = (specifier: string | undefined): boolean =>
  specifier === 'hono' ||
  (specifier !== undefined && specifier.startsWith('hono/'));

const isHonoPackageExport = (
  specifier: string | undefined,
  importedName: string | undefined
): boolean =>
  isHonoPackage(specifier) &&
  (importedName === 'Hono' ||
    (specifier === 'hono/hono-base' && importedName === 'HonoBase'));

const unwrapAwait = (node: AstNode | null | undefined): AstNode | undefined => {
  const unwrapped = unwrapNode(node);

  if (unwrapped?.type === 'AwaitExpression') {
    return unwrapNode(unwrapped.argument);
  }

  return unwrapped;
};

const parseSpecifiers = (
  specifierList: string,
  shouldAllowTypePrefix: boolean
): AliasSpecifier[] => {
  const specifiers: AliasSpecifier[] = [];

  for (const part of specifierList.split(',')) {
    const cleaned = shouldAllowTypePrefix
      ? part.trim().replace(/^type\s+/, '')
      : part.trim();

    if (cleaned.startsWith('type ')) {
      continue;
    }

    const match = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(
      cleaned
    );

    if (!match) {
      continue;
    }

    const [, localName, aliasedName] = match;

    if (localName) {
      specifiers.push({
        exportedName: aliasedName ?? localName,
        localName,
      });
    }
  }

  return specifiers;
};

const emptyHonoSymbols = (): ExportedHonoSymbols => ({
  apps: new Set<string>(),
  classes: new Set<string>(),
  factories: new Set<string>(),
});

const propagateRemoteSymbols = (
  remote: ExportedHonoSymbols,
  sourceName: string,
  targetName: string,
  target: { apps: Set<string>; classes: Set<string>; factories: Set<string> }
) => {
  if (remote.apps.has(sourceName)) {
    target.apps.add(targetName);
  }

  if (remote.classes.has(sourceName)) {
    target.classes.add(targetName);
  }

  if (remote.factories.has(sourceName)) {
    target.factories.add(targetName);
  }
};

const isHonoSuperName = (
  superExpr: string,
  bindings: FileHonoBindings
): boolean => {
  if (bindings.classes.has(superExpr)) {
    return true;
  }

  const dotIndex = superExpr.indexOf('.');

  if (dotIndex === -1) {
    return false;
  }

  const namespaceName = superExpr.slice(0, dotIndex);
  const memberName = superExpr.slice(dotIndex + 1);

  return (
    bindings.namespaces.has(namespaceName) &&
    (memberName === 'Hono' || memberName === 'HonoBase')
  );
};

const isHonoTextInit = (expr: string, bindings: FileHonoBindings): boolean => {
  const newMatch = /^new\s+([A-Za-z_$][\w$.]*)/.exec(expr);

  if (newMatch?.[1] && isHonoSuperName(newMatch[1], bindings)) {
    return true;
  }

  const callMatch = /^([A-Za-z_$][\w$]*)\s*\(/.exec(expr);

  if (callMatch?.[1] && bindings.factories.has(callMatch[1])) {
    return true;
  }

  const chainMatch = /^([A-Za-z_$][\w$]*)\s*\.([A-Za-z_$][\w$]*)\s*\(/.exec(
    expr
  );

  if (chainMatch) {
    const [, receiverName, methodName] = chainMatch;

    if (
      receiverName &&
      methodName &&
      bindings.vars.has(receiverName) &&
      honoFluentMethods.has(methodName)
    ) {
      return true;
    }
  }

  const identMatch = /^([A-Za-z_$][\w$]*)(?:\s+satisfies\b|\s+as\b|;|$)/.exec(
    expr
  );

  return Boolean(identMatch?.[1] && bindings.vars.has(identMatch[1]));
};

const blockTextReturnsHono = (
  body: string,
  bindings: FileHonoBindings
): boolean => {
  const localVars = new Set(bindings.vars);

  for (const match of body.matchAll(
    /const\s+([A-Za-z_$][\w$]*)(?:\s*:[^=]+)?\s*=\s*([^\n;]+)/g
  )) {
    const [, localName, init] = match;

    if (localName && init && isHonoTextInit(init.trim(), bindings)) {
      localVars.add(localName);
    }
  }

  const returnMatches = [...body.matchAll(/return\s+([^\n;]+)/g)];

  return (
    returnMatches.length > 0 &&
    returnMatches.every((match) => {
      const returnExpr = match[1]?.trim() ?? '';

      return isHonoTextInit(returnExpr, bindings) || localVars.has(returnExpr);
    })
  );
};

const collectRelativeImports = (
  source: string,
  directory: string,
  bindings: FileHonoBindings,
  visited: Set<string>
) => {
  const bindingTarget = {
    apps: bindings.vars,
    classes: bindings.classes,
    factories: bindings.factories,
  };

  for (const match of source.matchAll(
    /import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g
  )) {
    const [, list = '', moduleSpecifier = ''] = match;
    const specs = parseSpecifiers(list, true);

    if (isHonoPackage(moduleSpecifier)) {
      for (const spec of specs) {
        if (isHonoPackageExport(moduleSpecifier, spec.localName)) {
          bindings.classes.add(spec.exportedName);
        }
      }

      continue;
    }

    if (!isRelativeSpecifier(moduleSpecifier)) {
      continue;
    }

    const remote = exportedHonoSymbolsInFile(
      resolve(directory, moduleSpecifier),
      visited
    );

    for (const spec of specs) {
      propagateRemoteSymbols(
        remote,
        spec.localName,
        spec.exportedName,
        bindingTarget
      );
    }
  }

  for (const match of source.matchAll(
    /import\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*['"]([^'"]+)['"]/g
  )) {
    const [, alias, moduleSpecifier = ''] = match;

    if (alias && isHonoPackage(moduleSpecifier)) {
      bindings.namespaces.add(alias);
    }
  }

  for (const match of source.matchAll(
    /import\s+([A-Za-z_$][\w$]*)\s+from\s*['"](\.\.?\/[^'"]+)['"]/g
  )) {
    const [, localName, moduleSpecifier = ''] = match;

    if (!localName) {
      continue;
    }

    const remote = exportedHonoSymbolsInFile(
      resolve(directory, moduleSpecifier),
      visited
    );

    propagateRemoteSymbols(remote, 'default', localName, bindingTarget);
  }
};

const collectLocalHonoDeclarations = (
  source: string,
  bindings: FileHonoBindings,
  exported: ExportedHonoSymbols
) => {
  const declaredClasses: {
    exportedDefault: boolean;
    exportedNamed: boolean;
    name: string;
    superExpr: string;
  }[] = [];

  for (const match of source.matchAll(
    /(export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)\s+extends\s+([A-Za-z_$][\w$.]*)/g
  )) {
    const [, exportPrefix, name, superExpr] = match;

    if (name && superExpr) {
      declaredClasses.push({
        exportedDefault: Boolean(exportPrefix?.includes('default')),
        exportedNamed: Boolean(
          exportPrefix && !exportPrefix.includes('default')
        ),
        name,
        superExpr,
      });
    }
  }

  let hasNewClass = true;

  while (hasNewClass) {
    hasNewClass = false;

    for (const item of declaredClasses) {
      if (
        bindings.classes.has(item.name) ||
        !isHonoSuperName(item.superExpr, bindings)
      ) {
        continue;
      }

      bindings.classes.add(item.name);
      hasNewClass = true;

      if (item.exportedNamed) {
        exported.classes.add(item.name);
      }

      if (item.exportedDefault) {
        exported.classes.add('default');
      }
    }
  }

  for (const match of source.matchAll(
    /(export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*\([^)]*\)\s*(?::[^=]+)?=>\s*([^\n;{]+)/g
  )) {
    const [, exportPrefix, name, expr] = match;

    if (name && expr && isHonoTextInit(expr.trim(), bindings)) {
      bindings.factories.add(name);

      if (exportPrefix) {
        exported.factories.add(name);
      }
    }
  }

  for (const pattern of [
    /(export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*\([^)]*\)\s*(?::[^{=]+)?=>\s*\{([\s\S]*?)\n\s*\}/g,
    /(export\s+)?function\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{]+)?\{([\s\S]*?)\n\s*\}/g,
  ]) {
    for (const match of source.matchAll(pattern)) {
      const [, exportPrefix, name, body] = match;

      if (name && body && blockTextReturnsHono(body, bindings)) {
        bindings.factories.add(name);

        if (exportPrefix) {
          exported.factories.add(name);
        }
      }
    }
  }

  const variableInits: { exported: boolean; init: string; name: string }[] = [];

  for (const match of source.matchAll(
    /(export\s+)?const\s+([A-Za-z_$][\w$]*)(?:\s*:[^=]+)?\s*=\s*([^\n;]+)/g
  )) {
    const [, exportPrefix, name, init] = match;

    if (name && init) {
      variableInits.push({
        exported: Boolean(exportPrefix),
        init: init.trim(),
        name,
      });
    }
  }

  let hasNewVar = true;

  while (hasNewVar) {
    hasNewVar = false;

    for (const entry of variableInits) {
      if (
        bindings.vars.has(entry.name) ||
        !isHonoTextInit(entry.init, bindings)
      ) {
        continue;
      }

      bindings.vars.add(entry.name);
      hasNewVar = true;

      if (entry.exported) {
        exported.apps.add(entry.name);
      }
    }
  }
};

const collectExplicitExports = (
  source: string,
  directory: string,
  bindings: FileHonoBindings,
  exported: ExportedHonoSymbols,
  visited: Set<string>
) => {
  for (const match of source.matchAll(/export\s+default\s+([^\n;]+)/g)) {
    const trimmed = match[1]?.trim();

    if (trimmed && isHonoTextInit(trimmed, bindings)) {
      exported.apps.add('default');
    }
  }

  const localSymbols: ExportedHonoSymbols = {
    apps: bindings.vars,
    classes: bindings.classes,
    factories: bindings.factories,
  };

  for (const match of source.matchAll(
    /export\s*\{([^}]+)\}(?:\s*from\s*['"](\.\.?\/[^'"]+)['"])?/g
  )) {
    const [, list = '', relTarget] = match;
    const specs = parseSpecifiers(list, false);

    const sourceSymbols = relTarget
      ? exportedHonoSymbolsInFile(resolve(directory, relTarget), visited)
      : localSymbols;

    for (const spec of specs) {
      propagateRemoteSymbols(
        sourceSymbols,
        spec.localName,
        spec.exportedName,
        exported
      );
    }
  }

  for (const match of source.matchAll(
    /export\s*\*\s*from\s*['"](\.\.?\/[^'"]+)['"]/g
  )) {
    const relTarget = match[1];

    if (!relTarget) {
      continue;
    }

    const remote = exportedHonoSymbolsInFile(
      resolve(directory, relTarget),
      visited
    );

    for (const name of remote.apps) {
      if (name !== 'default') {
        exported.apps.add(name);
      }
    }

    for (const name of remote.classes) {
      if (name !== 'default') {
        exported.classes.add(name);
      }
    }

    for (const name of remote.factories) {
      if (name !== 'default') {
        exported.factories.add(name);
      }
    }
  }
};

const exportedHonoSymbolsInFile = (
  filePath: string,
  visited = new Set<string>()
): ExportedHonoSymbols => {
  const resolvedFile = resolveModuleFile(filePath);

  if (!resolvedFile || visited.has(resolvedFile)) {
    return emptyHonoSymbols();
  }

  visited.add(resolvedFile);

  let source: string;

  try {
    source = readFileSync(resolvedFile, 'utf8');
  } catch {
    return emptyHonoSymbols();
  }

  if (!source.includes('hono') && !/from\s*['"]\.\.?\//.test(source)) {
    return emptyHonoSymbols();
  }

  const directory = dirname(resolvedFile);

  const bindings: FileHonoBindings = {
    classes: new Set<string>(),
    factories: new Set<string>(),
    namespaces: new Set<string>(),
    vars: new Set<string>(),
  };

  const exported = emptyHonoSymbols();

  collectRelativeImports(source, directory, bindings, visited);
  collectLocalHonoDeclarations(source, bindings, exported);
  collectExplicitExports(source, directory, bindings, exported, visited);

  return exported;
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

    const wranglerConfig = filePath
      ? findNearestWranglerConfig(filePath, context.cwd)
      : undefined;

    if (wranglerConfig?.mainPath && filePath) {
      if (canonicalPath(wranglerConfig.mainPath) !== filePath) {
        return {};
      }
    } else if (filePath) {
      const cwd = context.cwd ? canonicalPath(context.cwd) : undefined;
      const relativePath = cwd ? relative(cwd, filePath) : undefined;

      const testCheckPath =
        relativePath &&
        !relativePath.startsWith('..') &&
        !isAbsolute(relativePath)
          ? relativePath
          : filePath;

      if (testFilePattern.test(testCheckPath)) {
        return {};
      }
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

    const relativeHonoExports = (specifier: string | undefined) => {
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
    };

    const importedRelativeExport = (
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
        return { exports: relativeHonoExports(source), name: 'default' };
      }

      if (definition.node.type === 'ImportSpecifier') {
        const importedName = propertyName(definition.node.imported);

        if (importedName) {
          return { exports: relativeHonoExports(source), name: importedName };
        }
      }

      return undefined;
    };

    const isHonoClassNode = (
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
        unwrapNode(classNode.superClass),
        visitedClasses
      );
    };

    const isHonoConstructorCallee = (
      node: AstNode | null | undefined,
      visitedClasses = new Set<AstNode>()
    ): boolean => {
      const target = unwrapNode(node);

      if (!target) {
        return false;
      }

      if (target.type === 'MemberExpression' && !target.computed) {
        const definition = resolveVariable(context, target.object)?.defs[0];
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

      const definition = resolveVariable(context, target)?.defs[0];

      if (!definition) {
        return false;
      }

      if (definition.type === 'ImportBinding') {
        const source = propertyName(definition.node.parent?.source);

        if (
          definition.node.type === 'ImportSpecifier' &&
          isHonoPackageExport(source, propertyName(definition.node.imported))
        ) {
          return true;
        }

        const relativeExport = importedRelativeExport(definition);

        return (
          relativeExport !== undefined &&
          relativeExport.exports.classes.has(relativeExport.name)
        );
      }

      if (definition.node.type === 'ClassDeclaration') {
        return isHonoClassNode(definition.node, visitedClasses);
      }

      if (definition.type === 'Variable') {
        return isHonoClassNode(
          unwrapNode(definition.node.init),
          visitedClasses
        );
      }

      return false;
    };

    const classHonoFields = (classNode: AstNode): Set<string> => {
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

          if (isHonoAppExpression(init, undefined)) {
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

          if (isConstructor && right && isHonoAppExpression(right, undefined)) {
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
      fnNode: AstNode,
      ownerClassNode: AstNode | undefined,
      visitedNodes: Set<AstNode>
    ): boolean => {
      if (
        visitedNodes.has(fnNode) ||
        !fnNode.body ||
        Array.isArray(fnNode.body)
      ) {
        return false;
      }

      const nextVisited = new Set(visitedNodes);
      nextVisited.add(fnNode);

      if (fnNode.body.type !== 'BlockStatement') {
        return isHonoAppExpression(fnNode.body, ownerClassNode, nextVisited);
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
          isHonoAppExpression(ret.argument, ownerClassNode, nextVisited)
        )
      );
    };

    const isHonoAppExpression = (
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
        return isHonoConstructorCallee(target.callee);
      }

      if (target.type === 'CallExpression') {
        const parts = memberCallParts(target);

        if (
          parts &&
          honoFluentMethods.has(parts.property) &&
          isHonoAppExpression(parts.object, ownerClassNode, nextVisited)
        ) {
          return true;
        }

        const callee = unwrapNode(target.callee);

        if (callee?.type === 'Identifier') {
          const definition = resolveVariable(context, callee)?.defs[0];
          const relativeExport = importedRelativeExport(definition);

          if (
            relativeExport &&
            relativeExport.exports.factories.has(relativeExport.name)
          ) {
            return true;
          }
        }

        const fn = referencedFunction(context, callee);

        return (
          fn !== undefined &&
          isHonoFactoryFunction(fn, ownerClassNode, nextVisited)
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
          classHonoFields(ownerClassNode).has(fieldName)
        );
      }

      if (target.type !== 'Identifier') {
        return false;
      }

      const variable = resolveVariable(context, target);

      if (!variable) {
        return false;
      }

      const relativeExport = importedRelativeExport(variable.defs[0]);

      if (
        relativeExport &&
        relativeExport.exports.apps.has(relativeExport.name)
      ) {
        return true;
      }

      const init = singleVariableInitializer(variable);

      return (
        init !== undefined &&
        isHonoAppExpression(init, ownerClassNode, nextVisited)
      );
    };

    const isDestructuredHonoFetch = (
      variable: ScopeVariable,
      ownerClassNode: AstNode | undefined
    ): boolean => {
      if (variable.defs.length !== 1) {
        return false;
      }

      const definition = variable.defs[0];

      if (definition?.type !== 'Variable') {
        return false;
      }

      const hasReassignment = variable.references.some(
        (reference) => reference.isWrite() && !reference.init
      );

      if (hasReassignment) {
        return false;
      }

      const declarator = definition.node;

      if (
        declarator.id?.type !== 'ObjectPattern' ||
        !isHonoAppExpression(declarator.init, ownerClassNode)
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

        return binding?.type === 'Identifier' && binding.name === variable.name;
      });
    };

    const isHonoFetchReference = (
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
          isHonoAppExpression(target.object, ownerClassNode)
        );
      }

      if (target.type === 'CallExpression') {
        const parts = memberCallParts(target);

        return (
          parts?.property === 'bind' &&
          isHonoFetchReference(parts.object, ownerClassNode, nextVisited)
        );
      }

      if (target.type !== 'Identifier') {
        return false;
      }

      const variable = resolveVariable(context, target);

      if (!variable) {
        return false;
      }

      if (isDestructuredHonoFetch(variable, ownerClassNode)) {
        return true;
      }

      const init = singleVariableInitializer(variable);

      return (
        init !== undefined &&
        isHonoFetchReference(init, ownerClassNode, nextVisited)
      );
    };

    const isRequestExpression = (
      node: AstNode | null | undefined,
      requestVars: Set<ScopeVariable>
    ): boolean => {
      const target = unwrapNode(node);

      if (!target) {
        return false;
      }

      if (target.type === 'Identifier') {
        const variable = resolveVariable(context, target);

        return variable !== undefined && requestVars.has(variable);
      }

      if (target.type === 'CallExpression') {
        const parts = memberCallParts(target);

        return (
          parts?.property === 'clone' &&
          isRequestExpression(parts.object, requestVars)
        );
      }

      if (target.type === 'NewExpression') {
        return (
          isUnshadowedGlobal(context, target.callee, 'Request') &&
          isRequestExpression(target.arguments?.[0], requestVars)
        );
      }

      return false;
    };

    const isResponseDerivedFromVar = (
      node: AstNode | null | undefined,
      responseVars: Set<ScopeVariable>
    ): boolean => {
      const target = unwrapAwait(node);

      if (!target) {
        return false;
      }

      if (target.type === 'Identifier') {
        const variable = resolveVariable(context, target);

        return variable !== undefined && responseVars.has(variable);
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

      const objectVar = resolveVariable(context, unwrapNode(firstArg.object));

      return objectVar !== undefined && responseVars.has(objectVar);
    };

    const extractInboundRequestParams = (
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

      const paramVar = declaredVariableByName(context, fnNode, binding.name);

      if (firstParam.type === 'RestElement') {
        return { requestVars, restParamVar: paramVar };
      }

      if (paramVar) {
        requestVars.add(paramVar);
      }

      return { requestVars, restParamVar: undefined };
    };

    const addDerivedRequestVars = (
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

          const variable = declaredVariableByName(context, decl, decl.id.name);

          if (!variable || requestVars.has(variable)) {
            continue;
          }

          const init = singleVariableInitializer(variable);

          if (init && isRequestExpression(init, requestVars)) {
            requestVars.add(variable);
            addedRequestVar = true;
          }
        }
      }
    };

    const functionDelegatesToHono = (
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

      const { requestVars, restParamVar } = extractInboundRequestParams(fnNode);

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
            resolveVariable(context, unwrapNode(firstArg.argument)) ===
            restParamVar
          );
        }

        return isRequestExpression(firstArg, requestVars);
      };

      const isValidDelegationCall = (
        expr: AstNode | null | undefined
      ): boolean => {
        const target = unwrapAwait(expr);

        if (target?.type !== 'CallExpression' || !forwardsRequest(target)) {
          return false;
        }

        if (isHonoFetchReference(target.callee, ownerClassNode)) {
          return true;
        }

        const helperFn = referencedFunction(context, target.callee);

        return (
          helperFn !== undefined &&
          functionDelegatesToHono(helperFn, ownerClassNode, nextVisited)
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

      addDerivedRequestVars(declarators, requestVars);

      const honoResponseVars = new Set<ScopeVariable>();

      for (const decl of declarators) {
        if (decl.id?.type !== 'Identifier') {
          continue;
        }

        const variable = declaredVariableByName(context, decl, decl.id.name);

        const init = variable ? singleVariableInitializer(variable) : undefined;

        if (variable && init && isValidDelegationCall(init)) {
          honoResponseVars.add(variable);
        }
      }

      const isValidReturn = (returnNode: AstNode): boolean =>
        isValidDelegationCall(returnNode.argument) ||
        isResponseDerivedFromVar(returnNode.argument, honoResponseVars);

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
            const variable = declaredVariableByName(
              context,
              stmt,
              stmt.id.name
            );

            if (variable && honoResponseVars.has(variable)) {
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

      walkDirectStatements(fnNode.body, (stmt) => {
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

    const isValidFetchHandler = (
      handlerNode: AstNode | null | undefined,
      ownerClassNode: AstNode | undefined
    ): boolean => {
      const target = unwrapNode(handlerNode);

      if (!target) {
        return false;
      }

      if (isHonoFetchReference(target, ownerClassNode)) {
        return true;
      }

      if (functionTypes.has(target.type)) {
        return functionDelegatesToHono(target, ownerClassNode);
      }

      if (target.type === 'Identifier') {
        const fn = referencedFunction(context, target);

        return fn !== undefined && functionDelegatesToHono(fn, ownerClassNode);
      }

      return false;
    };

    const checkHandlerObject = (objectNode: AstNode) => {
      let fetchProperty: AstNode | undefined;

      for (const prop of objectNode.properties ?? []) {
        if (prop.type === 'SpreadElement') {
          if (isHonoAppExpression(prop.argument, undefined)) {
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

      if (!isValidFetchHandler(handlerNode, undefined)) {
        reportFetch(fetchProperty);
      }
    };

    const checkWorkerEntrypointClass = (classNode: AstNode | undefined) => {
      if (
        !classNode ||
        classNode.abstract === true ||
        !extendsCloudflareClass(context, classNode, 'WorkerEntrypoint')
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

        if (!memberHandler || !isValidFetchHandler(memberHandler, classNode)) {
          reportFetch(member);
        }
      }
    };

    const resolveDeclaredClass = (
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

    const checkFactoryReturns = (callNode: AstNode) => {
      const fn = referencedFunction(context, callNode.callee);

      if (!fn?.body || Array.isArray(fn.body)) {
        return;
      }

      if (fn.body.type !== 'BlockStatement') {
        const returned = unwrapNode(fn.body);

        if (returned?.type === 'ObjectExpression') {
          checkHandlerObject(returned);
        }

        return;
      }

      walkDirectStatements(fn.body, (stmt) => {
        if (stmt.type !== 'ReturnStatement') {
          return;
        }

        const returned = resolveLocalValue(context, stmt.argument);

        if (returned?.type === 'ObjectExpression') {
          checkHandlerObject(returned);
        }
      });
    };

    const checkDefaultExportTarget = (target: AstNode | null | undefined) => {
      const node = unwrapNode(target);

      if (!node || isHonoAppExpression(node, undefined)) {
        return;
      }

      if (node.type === 'ObjectExpression') {
        checkHandlerObject(node);

        return;
      }

      if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
        checkWorkerEntrypointClass(node);

        return;
      }

      if (node.type === 'CallExpression') {
        checkFactoryReturns(node);

        return;
      }

      if (node.type !== 'Identifier') {
        return;
      }

      const declaredClass = resolveDeclaredClass(node);

      if (declaredClass) {
        checkWorkerEntrypointClass(declaredClass);

        return;
      }

      const resolved = resolveLocalValue(context, node);

      if (!resolved || isHonoAppExpression(resolved, undefined)) {
        return;
      }

      if (resolved.type === 'ObjectExpression') {
        checkHandlerObject(resolved);
      } else if (resolved.type === 'ClassExpression') {
        checkWorkerEntrypointClass(resolved);
      } else if (resolved.type === 'CallExpression') {
        checkFactoryReturns(resolved);
      }
    };

    return {
      ExportDefaultDeclaration(node: AstNode) {
        checkDefaultExportTarget(node.declaration);
      },
      ExportNamedDeclaration(node: AstNode) {
        if (node.exportKind === 'type') {
          return;
        }

        const decl = node.declaration;

        if (decl?.type === 'ClassDeclaration') {
          checkWorkerEntrypointClass(decl);

          return;
        }

        if (decl?.type === 'VariableDeclaration') {
          for (const declarator of decl.declarations ?? []) {
            const init = unwrapNode(declarator.init);

            if (init?.type === 'ClassExpression') {
              checkWorkerEntrypointClass(init);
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
            checkDefaultExportTarget(spec.local);
          } else {
            checkWorkerEntrypointClass(resolveDeclaredClass(spec.local));
          }
        }
      },
    };
  },
};
