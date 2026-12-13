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

type DurableObjectExport = { exportName: string; node: AstNode };

type AliasSpecifier = { exportedName: string; localName: string };

const isRelativeSpecifier = (s: string | undefined): s is string =>
  s !== undefined && (s.startsWith('./') || s.startsWith('../'));

const parseSpecifiers = (
  specifierList: string,
  shouldAllowTypePrefix: boolean
): AliasSpecifier[] => {
  const specifiers: AliasSpecifier[] = [];

  for (const part of specifierList.split(',')) {
    const cleaned = shouldAllowTypePrefix
      ? part.trim().replace(/^type\s+/, '')
      : part.trim();

    const match = cleaned.startsWith('type ')
      ? null
      : /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(cleaned);

    if (match?.[1]) {
      specifiers.push({
        exportedName: match[2] ?? match[1],
        localName: match[1],
      });
    }
  }

  return specifiers;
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

  const baseNames = new Set<string>(['DurableObject']);
  const namespaces = new Set<string>();
  const dir = dirname(resolvedFile);

  for (const [, list = '', mod = ''] of source.matchAll(
    /import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g
  )) {
    const specs = parseSpecifiers(list, true);

    if (mod === 'cloudflare:workers') {
      for (const spec of specs) {
        if (spec.localName === 'DurableObject') {
          baseNames.add(spec.exportedName);
        }
      }
    } else if (isRelativeSpecifier(mod)) {
      const importedDos = exportedDurableObjectsInFile(
        resolve(dir, mod),
        visited
      );

      for (const spec of specs) {
        if (importedDos.has(spec.localName)) {
          baseNames.add(spec.exportedName);
        }
      }
    } else if (specs.some((spec) => spec.exportedName === 'DurableObject')) {
      baseNames.delete('DurableObject');
    }
  }

  for (const [, alias] of source.matchAll(
    /import\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*['"]cloudflare:workers['"]/g
  )) {
    if (alias) {
      namespaces.add(alias);
    }
  }

  const declared = new Map<
    string,
    { abstract: boolean; exported: boolean; superExpr: string }
  >();

  for (const [, exp, abs, name, sup] of source.matchAll(
    /(export\s+(?:default\s+)?)?(abstract\s+)?class\s+([A-Za-z_$][\w$]*)\s+extends\s+([A-Za-z_$][\w$.]*)/g
  )) {
    if (name && sup) {
      declared.set(name, {
        abstract: Boolean(abs),
        exported: Boolean(exp),
        superExpr: sup,
      });
    }
  }

  const knownDos = new Set<string>();

  const isDoSuper = (sup: string) => {
    if (baseNames.has(sup) || knownDos.has(sup)) {
      return true;
    }

    const dot = sup.indexOf('.');

    return (
      dot !== -1 &&
      namespaces.has(sup.slice(0, dot)) &&
      sup.slice(dot + 1) === 'DurableObject'
    );
  };

  let changed = true;

  while (changed) {
    changed = false;

    for (const [name, info] of declared) {
      if (!knownDos.has(name) && isDoSuper(info.superExpr)) {
        knownDos.add(name);
        changed = true;
      }
    }
  }

  const exportedDos = new Set<string>();

  for (const [name, info] of declared) {
    if (info.exported && !info.abstract && knownDos.has(name)) {
      exportedDos.add(name);
    }
  }

  for (const [, list = '', relTarget] of source.matchAll(
    /export\s*\{([^}]+)\}(?:\s*from\s*['"](\.\.?\/[^'"]+)['"])?/g
  )) {
    const specs = parseSpecifiers(list, false);

    const remoteDos = relTarget
      ? exportedDurableObjectsInFile(resolve(dir, relTarget), visited)
      : undefined;

    for (const spec of specs) {
      if (remoteDos) {
        if (remoteDos.has(spec.localName)) {
          exportedDos.add(spec.exportedName);
        }

        continue;
      }

      const info = declared.get(spec.localName);

      const isDo =
        (info !== undefined &&
          !info.abstract &&
          knownDos.has(spec.localName)) ||
        (!info &&
          baseNames.has(spec.localName) &&
          spec.localName !== 'DurableObject');

      if (isDo) {
        exportedDos.add(spec.exportedName);
      }
    }
  }

  for (const [, relTarget] of source.matchAll(
    /export\s*\*\s*from\s*['"](\.\.?\/[^'"]+)['"]/g
  )) {
    if (!relTarget) {
      continue;
    }

    for (const name of exportedDurableObjectsInFile(
      resolve(dir, relTarget),
      visited
    )) {
      exportedDos.add(name);
    }
  }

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

  return (
    hasNonDoDefaultExport ||
    hasWorkerEntrypointExport ||
    durableObjectExports.some(
      (item) =>
        wranglerConfig?.localDurableObjectClasses.has(item.exportName) === true
    )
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

    const wranglerLocalDos =
      wranglerConfig?.localDurableObjectClasses ?? new Set<string>();

    const durableObjectExports: DurableObjectExport[] = [];
    const seenExports = new Set<string>();
    let hasNonDoDefault = false;
    let hasWorkerEntrypoint = false;

    const recordExport = (exportName: string, node: AstNode) => {
      if (!seenExports.has(exportName)) {
        seenExports.add(exportName);
        durableObjectExports.push({ exportName, node });
      }
    };

    const relativeExportedDos = (specifier: string | undefined) =>
      filePath && isRelativeSpecifier(specifier)
        ? exportedDurableObjectsInFile(resolve(dirname(filePath), specifier))
        : new Set<string>();

    const isImportedRelativeDo = (
      definition: { node: AstNode; type: string } | undefined
    ): boolean => {
      if (
        definition?.type !== 'ImportBinding' ||
        definition.node.type !== 'ImportSpecifier'
      ) {
        return false;
      }

      const importedName = propertyName(definition.node.imported);
      const source = propertyName(definition.node.parent?.source);

      return (
        importedName !== undefined &&
        relativeExportedDos(source).has(importedName)
      );
    };

    const isConcreteDoClass = (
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

      return (
        superClass?.type === 'Identifier' &&
        isImportedRelativeDo(resolveVariable(context, superClass)?.defs[0])
      );
    };

    const resolveDeclaredClassNode = (
      identifier: AstNode | null | undefined
    ) => {
      const target = unwrapNode(identifier);

      const definition =
        target?.type === 'Identifier'
          ? resolveVariable(context, target)?.defs[0]
          : undefined;

      if (!definition) {
        return undefined;
      }

      const classNode =
        definition.node.type === 'ClassDeclaration'
          ? definition.node
          : definition.type === 'Variable'
            ? unwrapNode(definition.node.init)
            : undefined;

      return { classNode, definition };
    };

    const isDoIdentifier = (
      identifier: AstNode | null | undefined
    ): boolean => {
      const resolved = resolveDeclaredClassNode(identifier);

      if (!resolved) {
        return false;
      }

      return resolved.classNode
        ? isConcreteDoClass(resolved.classNode)
        : isImportedRelativeDo(resolved.definition);
    };

    const isWorkerEntrypointIdentifier = (
      identifier: AstNode | null | undefined
    ): boolean => {
      const resolved = resolveDeclaredClassNode(identifier);

      return (
        resolved?.classNode !== undefined &&
        extendsCloudflareClass(context, resolved.classNode, 'WorkerEntrypoint')
      );
    };

    return {
      ExportNamedDeclaration(node: AstNode) {
        if (node.exportKind === 'type') {
          return;
        }

        const decl = node.declaration;

        if (decl?.type === 'ClassDeclaration') {
          const name = propertyName(decl.id);

          if (extendsCloudflareClass(context, decl, 'WorkerEntrypoint')) {
            hasWorkerEntrypoint = true;
          }

          if (name && (isConcreteDoClass(decl) || wranglerLocalDos.has(name))) {
            recordExport(name, decl);
          }

          return;
        }

        if (decl?.type === 'VariableDeclaration') {
          for (const d of decl.declarations ?? []) {
            if (d.id?.type !== 'Identifier' || !d.id.name) {
              continue;
            }

            const init = unwrapNode(d.init);

            if (extendsCloudflareClass(context, init, 'WorkerEntrypoint')) {
              hasWorkerEntrypoint = true;
            }

            if (
              (init?.type === 'ClassExpression' && isConcreteDoClass(init)) ||
              wranglerLocalDos.has(d.id.name)
            ) {
              recordExport(d.id.name, d);
            }
          }

          return;
        }

        const source = propertyName(node.source);
        const remoteDos = source ? relativeExportedDos(source) : undefined;

        for (const spec of node.specifiers ?? []) {
          if (spec.exportKind === 'type') {
            continue;
          }

          const localName = propertyName(spec.local);
          const exportName = propertyName(spec.exported) ?? localName;

          if (!exportName) {
            continue;
          }

          if (source) {
            if (
              (localName !== undefined && remoteDos?.has(localName)) ||
              wranglerLocalDos.has(exportName)
            ) {
              recordExport(exportName, spec);
            }

            continue;
          }

          if (isWorkerEntrypointIdentifier(spec.local)) {
            hasWorkerEntrypoint = true;
          }

          if (isDoIdentifier(spec.local) || wranglerLocalDos.has(exportName)) {
            recordExport(exportName, spec);
          }
        }
      },
      ExportDefaultDeclaration(node: AstNode) {
        const decl = unwrapNode(node.declaration);

        if (!decl) {
          return;
        }

        if (
          decl.type === 'ClassDeclaration' ||
          decl.type === 'ClassExpression'
        ) {
          if (isConcreteDoClass(decl)) {
            recordExport(propertyName(decl.id) ?? 'default', decl);

            return;
          }

          if (extendsCloudflareClass(context, decl, 'WorkerEntrypoint')) {
            hasWorkerEntrypoint = true;
          }

          hasNonDoDefault = true;

          return;
        }

        if (isDoIdentifier(decl)) {
          recordExport(propertyName(decl) ?? 'default', node);

          return;
        }

        if (isWorkerEntrypointIdentifier(decl)) {
          hasWorkerEntrypoint = true;
        }

        hasNonDoDefault = true;
      },
      ExportAllDeclaration(node: AstNode) {
        if (node.exportKind === 'type') {
          return;
        }

        for (const name of relativeExportedDos(propertyName(node.source))) {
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
            hasNonDoDefault,
            hasWorkerEntrypoint
          )
        ) {
          return;
        }

        for (const extra of durableObjectExports.slice(1)) {
          context.report({
            node: extra.node,
            messageId: 'multipleDurableObjects',
            data: { first: first.exportName, second: extra.exportName },
          });
        }
      },
    };
  },
};
