import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import {
  extendsCloudflareClass,
  propertyName,
  resolveVariable,
  unwrapNode,
  type AstNode,
  type RuleContext,
} from '../ast.ts';
import {
  canonicalPath,
  findNearestWranglerConfig,
  resolveModuleFile,
  type WranglerConfigInfo,
} from './wrangler.ts';

type DurableObjectExport = {
  exportName: string;
  node: AstNode;
};

type DeclaredClassInfo = {
  abstract: boolean;
  exported: boolean;
  superExpr: string;
};

type AliasSpecifier = {
  exportedName: string;
  localName: string;
};

const isRelativeSpecifier = (
  specifier: string | undefined
): specifier is string =>
  specifier !== undefined &&
  (specifier.startsWith('./') || specifier.startsWith('../'));

const parseAliasSpecifier = (
  rawPart: string,
  shouldAllowTypePrefix: boolean
): AliasSpecifier | undefined => {
  const cleaned = shouldAllowTypePrefix
    ? rawPart.trim().replace(/^type\s+/, '')
    : rawPart.trim();

  if (cleaned.startsWith('type ')) {
    return undefined;
  }

  const match = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(
    cleaned
  );

  if (!match) {
    return undefined;
  }

  const [, localName, aliasedName] = match;

  if (!localName) {
    return undefined;
  }

  return {
    exportedName: aliasedName ?? localName,
    localName,
  };
};

const parseSpecifierList = (
  specifierList: string,
  shouldAllowTypePrefix: boolean
): AliasSpecifier[] => {
  const parsedSpecifiers: AliasSpecifier[] = [];

  for (const part of specifierList.split(',')) {
    const parsed = parseAliasSpecifier(part, shouldAllowTypePrefix);

    if (parsed) {
      parsedSpecifiers.push(parsed);
    }
  }

  return parsedSpecifiers;
};

const addMatchingExportedNames = (
  specifiers: AliasSpecifier[],
  matchesLocalName: (localName: string) => boolean,
  target: Set<string>
) => {
  for (const spec of specifiers) {
    if (matchesLocalName(spec.localName)) {
      target.add(spec.exportedName);
    }
  }
};

const collectFileDoImports = (
  source: string,
  resolvedFile: string,
  visited: Set<string>
) => {
  const baseClassNames = new Set<string>(['DurableObject']);
  const namespaceImports = new Set<string>();

  for (const [, specifierList = '', sourceModule = ''] of source.matchAll(
    /import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g
  )) {
    const specifiers = parseSpecifierList(specifierList, true);

    if (sourceModule === 'cloudflare:workers') {
      addMatchingExportedNames(
        specifiers,
        (localName) => localName === 'DurableObject',
        baseClassNames
      );

      continue;
    }

    if (isRelativeSpecifier(sourceModule)) {
      const importedDos = exportedDurableObjectsInFile(
        resolve(dirname(resolvedFile), sourceModule),
        visited
      );

      addMatchingExportedNames(
        specifiers,
        (localName) => importedDos.has(localName),
        baseClassNames
      );

      continue;
    }

    if (specifiers.some((spec) => spec.exportedName === 'DurableObject')) {
      baseClassNames.delete('DurableObject');
    }
  }

  for (const [, namespaceAlias] of source.matchAll(
    /import\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*['"]cloudflare:workers['"]/g
  )) {
    if (namespaceAlias) {
      namespaceImports.add(namespaceAlias);
    }
  }

  return { baseClassNames, namespaceImports };
};

const collectDeclaredDoClasses = (
  source: string,
  baseClassNames: Set<string>,
  namespaceImports: Set<string>
) => {
  const declaredClasses = new Map<string, DeclaredClassInfo>();

  for (const [
    ,
    exportPrefix,
    abstractKeyword,
    className,
    superExpr,
  ] of source.matchAll(
    /(export\s+(?:default\s+)?)?(abstract\s+)?class\s+([A-Za-z_$][\w$]*)\s+extends\s+([A-Za-z_$][\w$.]*)/g
  )) {
    if (className && superExpr) {
      declaredClasses.set(className, {
        abstract: Boolean(abstractKeyword),
        exported: Boolean(exportPrefix),
        superExpr,
      });
    }
  }

  const knownDoClasses = new Set<string>();

  const isDoSuper = (superExpr: string) => {
    if (baseClassNames.has(superExpr) || knownDoClasses.has(superExpr)) {
      return true;
    }

    const dotIndex = superExpr.indexOf('.');

    if (dotIndex === -1) {
      return false;
    }

    const namespaceAlias = superExpr.slice(0, dotIndex);
    const property = superExpr.slice(dotIndex + 1);

    return namespaceImports.has(namespaceAlias) && property === 'DurableObject';
  };

  let changed = true;

  while (changed) {
    changed = false;

    for (const [className, info] of declaredClasses) {
      if (!knownDoClasses.has(className) && isDoSuper(info.superExpr)) {
        knownDoClasses.add(className);
        changed = true;
      }
    }
  }

  return { declaredClasses, knownDoClasses };
};

const addNamedExportedDos = (
  exportedDos: Set<string>,
  source: string,
  resolvedFile: string,
  visited: Set<string>,
  declaredClasses: Map<string, DeclaredClassInfo>,
  knownDoClasses: Set<string>,
  baseClassNames: Set<string>
) => {
  for (const [, specifierList = '', relTarget] of source.matchAll(
    /export\s*\{([^}]+)\}(?:\s*from\s*['"](\.\.?\/[^'"]+)['"])?/g
  )) {
    const specifiers = parseSpecifierList(specifierList, false);

    if (relTarget) {
      const remoteDos = exportedDurableObjectsInFile(
        resolve(dirname(resolvedFile), relTarget),
        visited
      );

      addMatchingExportedNames(
        specifiers,
        (localName) => remoteDos.has(localName),
        exportedDos
      );

      continue;
    }

    for (const spec of specifiers) {
      const declared = declaredClasses.get(spec.localName);

      const isDeclaredDo =
        declared !== undefined &&
        !declared.abstract &&
        knownDoClasses.has(spec.localName);

      const isReexportedImportedDo =
        !declared &&
        baseClassNames.has(spec.localName) &&
        spec.localName !== 'DurableObject';

      if (isDeclaredDo || isReexportedImportedDo) {
        exportedDos.add(spec.exportedName);
      }
    }
  }
};

const addStarReexportedDos = (
  exportedDos: Set<string>,
  source: string,
  resolvedFile: string,
  visited: Set<string>
) => {
  for (const [, relTarget] of source.matchAll(
    /export\s*\*\s*from\s*['"](\.\.?\/[^'"]+)['"]/g
  )) {
    if (!relTarget) {
      continue;
    }

    const remoteDos = exportedDurableObjectsInFile(
      resolve(dirname(resolvedFile), relTarget),
      visited
    );

    for (const name of remoteDos) {
      exportedDos.add(name);
    }
  }
};

const exportedDurableObjectsInFile = (
  filePath: string,
  visited = new Set<string>()
): Set<string> => {
  const resolvedFile = resolveModuleFile(filePath);

  if (!resolvedFile || visited.has(resolvedFile)) {
    return new Set();
  }

  visited.add(resolvedFile);

  let source: string;

  try {
    source = readFileSync(resolvedFile, 'utf8');
  } catch {
    return new Set();
  }

  const { baseClassNames, namespaceImports } = collectFileDoImports(
    source,
    resolvedFile,
    visited
  );

  const { declaredClasses, knownDoClasses } = collectDeclaredDoClasses(
    source,
    baseClassNames,
    namespaceImports
  );

  const exportedDos = new Set<string>();

  for (const [className, info] of declaredClasses) {
    if (info.exported && !info.abstract && knownDoClasses.has(className)) {
      exportedDos.add(className);
    }
  }

  addNamedExportedDos(
    exportedDos,
    source,
    resolvedFile,
    visited,
    declaredClasses,
    knownDoClasses,
    baseClassNames
  );

  addStarReexportedDos(exportedDos, source, resolvedFile, visited);

  return exportedDos;
};

const isWorkerEntrypointFile = (
  filePath: string | undefined,
  wranglerConfig: WranglerConfigInfo | undefined,
  durableObjectExports: DurableObjectExport[],
  hasNonDoDefaultExport: boolean,
  hasWorkerEntrypointExport: boolean
): boolean => {
  if (wranglerConfig?.mainPath && filePath) {
    return canonicalPath(wranglerConfig.mainPath) === filePath;
  }

  const wranglerLocalDoClasses =
    wranglerConfig?.localDurableObjectClasses ?? new Set<string>();

  const matchesWranglerBindings =
    wranglerConfig !== undefined &&
    durableObjectExports.some((item) =>
      wranglerLocalDoClasses.has(item.exportName)
    );

  return (
    hasNonDoDefaultExport ||
    hasWorkerEntrypointExport ||
    matchesWranglerBindings
  );
};

export const oneDurableObjectPerWorkerRule = {
  meta: {
    type: 'suggestion' as const,
    docs: {
      category: 'opinionated-cf',
      description:
        'Require each Worker to export at most one Durable Object class.',
    },
    schema: [],
    messages: {
      multipleDurableObjects:
        'This Worker exports multiple Durable Object classes ({{first}} and {{second}}). Export only one Durable Object class per Worker and move additional Durable Objects into their own Workers.',
    },
  },
  create(context: RuleContext<'multipleDurableObjects'>) {
    const rawFilename = context.physicalFilename ?? context.filename;
    const filePath = rawFilename ? canonicalPath(rawFilename) : undefined;

    const wranglerConfig = filePath
      ? findNearestWranglerConfig(filePath, context.cwd)
      : undefined;

    const wranglerLocalDoClasses =
      wranglerConfig?.localDurableObjectClasses ?? new Set<string>();

    const durableObjectExports: DurableObjectExport[] = [];
    const seenExportNames = new Set<string>();
    let hasNonDoDefaultExport = false;
    let hasWorkerEntrypointExport = false;

    const recordExport = (exportName: string, node: AstNode) => {
      if (seenExportNames.has(exportName)) {
        return;
      }

      seenExportNames.add(exportName);
      durableObjectExports.push({ exportName, node });
    };

    const relativeModuleExportedDos = (specifier: string | undefined) => {
      if (!filePath || !isRelativeSpecifier(specifier)) {
        return new Set<string>();
      }

      return exportedDurableObjectsInFile(
        resolve(dirname(filePath), specifier)
      );
    };

    const isImportedRelativeDurableObject = (
      definition: { node: AstNode; type: string } | undefined
    ): boolean => {
      if (definition?.type !== 'ImportBinding') {
        return false;
      }

      const source = propertyName(definition.node.parent?.source);

      const importedName =
        definition.node.type === 'ImportSpecifier'
          ? propertyName(definition.node.imported)
          : undefined;

      return (
        importedName !== undefined &&
        relativeModuleExportedDos(source).has(importedName)
      );
    };

    const isConcreteDurableObjectClass = (
      classNode: AstNode | null | undefined,
      visited = new Set<AstNode>()
    ): boolean => {
      if (!classNode || classNode.abstract === true) {
        return false;
      }

      if (
        extendsCloudflareClass(context, classNode, 'DurableObject', visited)
      ) {
        return true;
      }

      const superClass = unwrapNode(classNode.superClass);

      if (superClass?.type !== 'Identifier') {
        return false;
      }

      const definition = resolveVariable(context, superClass)?.defs[0];

      return isImportedRelativeDurableObject(definition);
    };

    const isDurableObjectIdentifier = (
      identifier: AstNode | null | undefined
    ) => {
      const target = unwrapNode(identifier);

      if (target?.type !== 'Identifier') {
        return false;
      }

      const definition = resolveVariable(context, target)?.defs[0];

      if (!definition) {
        return false;
      }

      if (definition.node.type === 'ClassDeclaration') {
        return isConcreteDurableObjectClass(definition.node);
      }

      if (definition.type === 'Variable') {
        const init = unwrapNode(definition.node.init);

        return (
          init?.type === 'ClassExpression' && isConcreteDurableObjectClass(init)
        );
      }

      return isImportedRelativeDurableObject(definition);
    };

    const isWorkerEntrypointIdentifier = (
      identifier: AstNode | null | undefined
    ): boolean => {
      const target = unwrapNode(identifier);

      const definition =
        target?.type === 'Identifier'
          ? resolveVariable(context, target)?.defs[0]
          : undefined;

      if (definition?.node.type === 'ClassDeclaration') {
        return extendsCloudflareClass(
          context,
          definition.node,
          'WorkerEntrypoint'
        );
      }

      if (definition?.type === 'Variable') {
        return extendsCloudflareClass(
          context,
          unwrapNode(definition.node.init),
          'WorkerEntrypoint'
        );
      }

      return false;
    };

    const recordNamedSpecifiers = (node: AstNode) => {
      const reexportSource = propertyName(node.source);

      const reexportedDos = reexportSource
        ? relativeModuleExportedDos(reexportSource)
        : undefined;

      for (const specifier of node.specifiers ?? []) {
        if (specifier.exportKind === 'type') {
          continue;
        }

        const localName = propertyName(specifier.local);
        const exportName = propertyName(specifier.exported) ?? localName;

        if (!exportName) {
          continue;
        }

        if (reexportSource) {
          if (
            (localName !== undefined && reexportedDos?.has(localName)) ||
            wranglerLocalDoClasses.has(exportName)
          ) {
            recordExport(exportName, specifier);
          }

          continue;
        }

        if (isWorkerEntrypointIdentifier(specifier.local)) {
          hasWorkerEntrypointExport = true;
        }

        if (
          isDurableObjectIdentifier(specifier.local) ||
          wranglerLocalDoClasses.has(exportName)
        ) {
          recordExport(exportName, specifier);
        }
      }
    };

    return {
      ExportNamedDeclaration(node: AstNode) {
        if (node.exportKind === 'type') {
          return;
        }

        const declaration = node.declaration;

        if (declaration?.type === 'ClassDeclaration') {
          const name = propertyName(declaration.id);

          if (
            extendsCloudflareClass(context, declaration, 'WorkerEntrypoint')
          ) {
            hasWorkerEntrypointExport = true;
          }

          if (
            name &&
            (isConcreteDurableObjectClass(declaration) ||
              wranglerLocalDoClasses.has(name))
          ) {
            recordExport(name, declaration);
          }

          return;
        }

        if (declaration?.type === 'VariableDeclaration') {
          for (const declarator of declaration.declarations ?? []) {
            if (declarator.id?.type !== 'Identifier' || !declarator.id.name) {
              continue;
            }

            const init = unwrapNode(declarator.init);

            if (extendsCloudflareClass(context, init, 'WorkerEntrypoint')) {
              hasWorkerEntrypointExport = true;
            }

            if (
              (init?.type === 'ClassExpression' &&
                isConcreteDurableObjectClass(init)) ||
              wranglerLocalDoClasses.has(declarator.id.name)
            ) {
              recordExport(declarator.id.name, declarator);
            }
          }

          return;
        }

        recordNamedSpecifiers(node);
      },
      ExportDefaultDeclaration(node: AstNode) {
        const declaration = unwrapNode(node.declaration);

        if (!declaration) {
          return;
        }

        if (
          declaration.type === 'ClassDeclaration' ||
          declaration.type === 'ClassExpression'
        ) {
          if (isConcreteDurableObjectClass(declaration)) {
            const name = propertyName(declaration.id) ?? 'default';
            recordExport(name, declaration);

            return;
          }

          if (
            extendsCloudflareClass(context, declaration, 'WorkerEntrypoint')
          ) {
            hasWorkerEntrypointExport = true;
          }

          hasNonDoDefaultExport = true;

          return;
        }

        if (isDurableObjectIdentifier(declaration)) {
          const name = propertyName(declaration) ?? 'default';
          recordExport(name, node);

          return;
        }

        if (isWorkerEntrypointIdentifier(declaration)) {
          hasWorkerEntrypointExport = true;
        }

        hasNonDoDefaultExport = true;
      },
      ExportAllDeclaration(node: AstNode) {
        if (node.exportKind === 'type') {
          return;
        }

        const reexportSource = propertyName(node.source);
        const reexportedDos = relativeModuleExportedDos(reexportSource);

        for (const name of reexportedDos) {
          recordExport(name, node);
        }
      },
      'Program:exit'() {
        const first = durableObjectExports[0];

        if (
          !first ||
          durableObjectExports.length <= 1 ||
          !isWorkerEntrypointFile(
            filePath,
            wranglerConfig,
            durableObjectExports,
            hasNonDoDefaultExport,
            hasWorkerEntrypointExport
          )
        ) {
          return;
        }

        for (const extra of durableObjectExports.slice(1)) {
          context.report({
            node: extra.node,
            messageId: 'multipleDurableObjects',
            data: {
              first: first.exportName,
              second: extra.exportName,
            },
          });
        }
      },
    };
  },
};
