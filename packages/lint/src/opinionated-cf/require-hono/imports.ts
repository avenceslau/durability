import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { resolveModuleFile } from '../wrangler.ts';

export type HonoSymbolKind = 'apps' | 'classes' | 'factories';

export type ExportedHonoSymbols = {
  apps: Set<string>;
  classes: Set<string>;
  factories: Set<string>;
};

type FileHonoBindings = ExportedHonoSymbols & {
  namespaces: Set<string>;
};

type AliasSpecifier = {
  exportedName: string;
  localName: string;
};

const honoSymbolKinds: readonly HonoSymbolKind[] = [
  'apps',
  'classes',
  'factories',
];

export const honoFluentMethods = new Set([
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

export const isRelativeSpecifier = (
  specifier: string | undefined
): specifier is string =>
  specifier !== undefined &&
  (specifier.startsWith('./') || specifier.startsWith('../'));

export const isHonoPackage = (specifier: string | undefined): boolean =>
  specifier === 'hono' ||
  (specifier !== undefined && specifier.startsWith('hono/'));

export const isHonoPackageExport = (
  specifier: string | undefined,
  importedName: string | undefined
): boolean =>
  isHonoPackage(specifier) &&
  (importedName === 'Hono' ||
    (specifier === 'hono/hono-base' && importedName === 'HonoBase'));

export const emptyHonoSymbols = (): ExportedHonoSymbols => ({
  apps: new Set<string>(),
  classes: new Set<string>(),
  factories: new Set<string>(),
});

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

const propagateRemoteSymbols = (
  remote: ExportedHonoSymbols,
  sourceName: string,
  targetName: string,
  target: ExportedHonoSymbols
) => {
  for (const kind of honoSymbolKinds) {
    if (remote[kind].has(sourceName)) {
      target[kind].add(targetName);
    }
  }
};

const copyNonDefaultSymbols = (
  remote: ExportedHonoSymbols,
  exported: ExportedHonoSymbols
) => {
  for (const kind of honoSymbolKinds) {
    for (const name of remote[kind]) {
      if (name !== 'default') {
        exported[kind].add(name);
      }
    }
  }
};

const repeatUntilStable = <Entry>(
  entries: Entry[],
  tryAdd: (entry: Entry) => boolean
) => {
  let hasChanged = true;

  while (hasChanged) {
    hasChanged = false;

    for (const entry of entries) {
      if (tryAdd(entry)) {
        hasChanged = true;
      }
    }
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
      bindings.apps.has(receiverName) &&
      honoFluentMethods.has(methodName)
    ) {
      return true;
    }
  }

  const identMatch = /^([A-Za-z_$][\w$]*)(?:\s+satisfies\b|\s+as\b|;|$)/.exec(
    expr
  );

  return Boolean(identMatch?.[1] && bindings.apps.has(identMatch[1]));
};

const blockTextReturnsHono = (
  body: string,
  bindings: FileHonoBindings
): boolean => {
  const localApps = new Set(bindings.apps);

  for (const match of body.matchAll(
    /const\s+([A-Za-z_$][\w$]*)(?:\s*:[^=]+)?\s*=\s*([^\n;]+)/g
  )) {
    const [, localName, init] = match;

    if (localName && init && isHonoTextInit(init.trim(), bindings)) {
      localApps.add(localName);
    }
  }

  const returnMatches = [...body.matchAll(/return\s+([^\n;]+)/g)];

  return (
    returnMatches.length > 0 &&
    returnMatches.every((match) => {
      const returnExpr = match[1]?.trim() ?? '';

      return isHonoTextInit(returnExpr, bindings) || localApps.has(returnExpr);
    })
  );
};

const addNamedHonoImports = (
  moduleSpecifier: string,
  specs: AliasSpecifier[],
  bindings: FileHonoBindings
) => {
  for (const spec of specs) {
    if (isHonoPackageExport(moduleSpecifier, spec.localName)) {
      bindings.classes.add(spec.exportedName);
    }
  }
};

const collectRelativeImports = (
  source: string,
  directory: string,
  bindings: FileHonoBindings,
  visited: Set<string>
) => {
  for (const match of source.matchAll(
    /import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g
  )) {
    const [, specifierList = '', moduleSpecifier = ''] = match;
    const specs = parseSpecifiers(specifierList, true);

    if (isHonoPackage(moduleSpecifier)) {
      addNamedHonoImports(moduleSpecifier, specs, bindings);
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
        bindings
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

    propagateRemoteSymbols(remote, 'default', localName, bindings);
  }
};

const collectFactoryMatches = (
  source: string,
  pattern: RegExp,
  returnsHono: (text: string, bindings: FileHonoBindings) => boolean,
  bindings: FileHonoBindings,
  exported: ExportedHonoSymbols
) => {
  for (const match of source.matchAll(pattern)) {
    const [, exportPrefix, name, body] = match;

    if (!name || !body || !returnsHono(body, bindings)) {
      continue;
    }

    bindings.factories.add(name);

    if (exportPrefix) {
      exported.factories.add(name);
    }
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

  repeatUntilStable(declaredClasses, (item) => {
    if (
      bindings.classes.has(item.name) ||
      !isHonoSuperName(item.superExpr, bindings)
    ) {
      return false;
    }

    bindings.classes.add(item.name);

    if (item.exportedNamed) {
      exported.classes.add(item.name);
    }

    if (item.exportedDefault) {
      exported.classes.add('default');
    }

    return true;
  });

  collectFactoryMatches(
    source,
    /(export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*\([^)]*\)\s*(?::[^=]+)?=>\s*([^\n;{]+)/g,
    (expr, currentBindings) => isHonoTextInit(expr.trim(), currentBindings),
    bindings,
    exported
  );
  collectFactoryMatches(
    source,
    /(export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*\([^)]*\)\s*(?::[^{=]+)?=>\s*\{([\s\S]*?)\n\s*\}/g,
    blockTextReturnsHono,
    bindings,
    exported
  );
  collectFactoryMatches(
    source,
    /(export\s+)?function\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{]+)?\{([\s\S]*?)\n\s*\}/g,
    blockTextReturnsHono,
    bindings,
    exported
  );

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

  repeatUntilStable(variableInits, (entry) => {
    if (
      bindings.apps.has(entry.name) ||
      !isHonoTextInit(entry.init, bindings)
    ) {
      return false;
    }

    bindings.apps.add(entry.name);

    if (entry.exported) {
      exported.apps.add(entry.name);
    }

    return true;
  });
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

  for (const match of source.matchAll(
    /export\s*\{([^}]+)\}(?:\s*from\s*['"](\.\.?\/[^'"]+)['"])?/g
  )) {
    const [, specifierList = '', relTarget] = match;
    const specs = parseSpecifiers(specifierList, false);

    const sourceSymbols = relTarget
      ? exportedHonoSymbolsInFile(resolve(directory, relTarget), visited)
      : bindings;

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

    copyNonDefaultSymbols(remote, exported);
  }
};

export const exportedHonoSymbolsInFile = (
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
    ...emptyHonoSymbols(),
    namespaces: new Set<string>(),
  };

  const exported = emptyHonoSymbols();

  collectRelativeImports(source, directory, bindings, visited);
  collectLocalHonoDeclarations(source, bindings, exported);
  collectExplicitExports(source, directory, bindings, exported, visited);

  return exported;
};
