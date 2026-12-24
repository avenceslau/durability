import { execFileSync } from 'node:child_process';
import { globSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import * as v from 'valibot';

const repository = resolve(import.meta.dirname, '../../..');
const specs = 'packages/durability/specs';
const source = 'packages/durability/src';
const manifest = 'packages/durability/package.json';

const shared = new Set([
  '.github/workflows/ci.yaml',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  manifest,
  'packages/durability/tsconfig.json',
  `${specs}/tsconfig.json`,
]);

type Manifest = {
  version: string;
  exports: Record<string, string>;
  publishConfig: { exports: Record<string, Record<string, string>> };
};

function readManifest<T>(revision: string, file: string): T {
  const contents = execFileSync('git', ['show', `${revision}:${file}`], {
    encoding: 'utf8',
  });

  return JSON.parse(contents);
}

type RootManifest = { scripts: Record<string, string> };

const sharedScript =
  /^(pnpm:|(pre|post)?(spec|install|prepare|publish|build|dependencies)(:|$))/;

export function onlyAddsUnrelatedScripts(
  before: RootManifest,
  after: RootManifest
) {
  if (!v.is(v.record(v.string(), v.string()), after.scripts)) {
    return false;
  }

  const scripts = { ...after.scripts };

  for (const name of Object.keys(scripts)) {
    if (Object.hasOwn(before.scripts, name)) {
      continue;
    }

    if (sharedScript.test(name)) {
      return false;
    }

    delete scripts[name];
  }

  return JSON.stringify(before) === JSON.stringify({ ...after, scripts });
}

function addedExports(before: Manifest, after: Manifest) {
  const additions = new Set<string>();
  const remaining = structuredClone(after);
  remaining.version = before.version;

  for (const [previous, current] of [
    [before.exports, remaining.exports],
    [before.publishConfig.exports, remaining.publishConfig.exports],
  ] as const) {
    for (const key of Object.keys(current)) {
      if (Object.hasOwn(previous, key)) {
        continue;
      }

      if (!key.startsWith('./') || key.includes('*')) {
        return;
      }

      additions.add(key.replace(/^\./, 'durability'));
      delete current[key];
    }
  }

  // Preserve condition order: reordering an existing export can change resolution.
  return JSON.stringify(before) === JSON.stringify(remaining)
    ? additions
    : undefined;
}

function gitPath(path: string) {
  return path.replaceAll(sep, '/');
}

export function models(root = repository) {
  const files = globSync(`${specs}/*/*.tla.ts`, { cwd: root })
    .map(gitPath)
    .sort();

  if (!files.length) {
    throw new Error('No formal specifications found');
  }

  const areas = Map.groupBy(files, (file) => basename(dirname(file)));

  for (const area of areas.keys()) {
    if (!/^[a-z][a-z0-9-]*$/.test(area)) {
      throw new Error(`Invalid specification area: ${area}`);
    }
  }

  return areas;
}

function production(file: string) {
  return (
    file.endsWith('.ts') &&
    !file.endsWith('.test.ts') &&
    !file.includes('/tests/') &&
    !file.includes('/test-')
  );
}

function* imports(root: string, file: string) {
  const path = resolve(root, file);

  const { importedFiles } = ts.preProcessFile(
    readFileSync(path, 'utf8'),
    true,
    true
  );

  for (const { fileName } of importedFiles) {
    if (fileName.startsWith('node:') || fileName.startsWith('cloudflare:')) {
      continue;
    }

    const { resolvedModule } = ts.resolveModuleName(
      fileName,
      path,
      { moduleResolution: ts.ModuleResolutionKind.Bundler },
      ts.sys
    );

    if (!resolvedModule) {
      throw new Error(`Cannot resolve ${fileName} from ${file}`);
    }

    const dependency = gitPath(relative(root, resolvedModule.resolvedFileName));

    if (
      !dependency.startsWith('..') &&
      !dependency.split('/').includes('node_modules')
    ) {
      yield { fileName, dependency };
    }
  }
}

// Protocol models need implementation roots even when they import no runtime code.
const implementations = new Map([
  ['retries', ['utils.ts']],
  ['operations', ['operations', 'alarms', 'memoize']],
]);

export function affectedAreas(
  files: string[],
  root = repository,
  manifests?: [Manifest, Manifest]
) {
  // TypeScript resolves workspace packages to real paths, which must stay under root.
  root = realpathSync(root);

  const areas = models(root);
  const changed = new Set(files);
  const additions = manifests && addedExports(...manifests);

  if (additions) {
    changed.delete(manifest);
  }

  const dependencies = new Map<
    string,
    { fileName: string; dependency: string }[]
  >();

  function affected(roots: string[]) {
    const reachable = new Set(roots);

    for (const file of reachable) {
      const [directory, workspace] = file.split('/');

      if (
        changed.has(file) ||
        (directory === 'packages' &&
          changed.has(`packages/${workspace}/package.json`))
      ) {
        return true;
      }

      const paths = dependencies.get(file) ?? [...imports(root, file)];
      dependencies.set(file, paths);

      for (const { fileName, dependency } of paths) {
        if (additions?.has(fileName)) {
          return true;
        }

        reachable.add(dependency);
      }
    }

    return false;
  }

  for (const file of changed) {
    if (
      shared.has(file) ||
      (file.startsWith('packages/typescript-config/') &&
        file.endsWith('.json')) ||
      (dirname(file) === specs && production(file)) ||
      (file.startsWith(`${specs}/`) &&
        file.endsWith('.tla.ts') &&
        !areas.has(basename(dirname(file))))
    ) {
      return [...areas.keys()];
    }
  }

  if (affected([`${specs}/check.ts`, `${specs}/select.ts`])) {
    return [...areas.keys()];
  }

  const selected: string[] = [];

  for (const [area, modelFiles] of areas) {
    const names = implementations.get(area) ?? [area];
    const owners = names.map((name) => `${source}/${name}`);

    const sources = owners.flatMap((owner) =>
      globSync(owner.endsWith('.ts') ? owner : `${owner}/**/*.ts`, {
        cwd: root,
      })
        .map(gitPath)
        .filter(production)
    );

    if (!sources.length) {
      throw new Error(`Missing implementation for ${area}`);
    }

    // Deleted files no longer appear in the glob or the import graph.
    const owned = files.some(
      (file) =>
        production(file) &&
        (file.startsWith(`${specs}/${area}/`) ||
          owners.some((owner) => file.startsWith(`${owner}/`)))
    );

    if (owned || affected([...modelFiles, ...sources])) {
      selected.push(area);
    }
  }

  return selected;
}

if (import.meta.main) {
  const [, , base, head] = process.argv;

  if (!base || !head) {
    throw new Error('Expected base and head revisions');
  }

  const ancestor = execFileSync('git', ['merge-base', base, head], {
    encoding: 'utf8',
  }).trim();

  // Treat renames as deletion plus addition so both owners are considered.
  const diff = execFileSync(
    'git',
    ['diff', '--name-only', '--no-renames', '-z', ancestor, head, '--'],
    { encoding: 'utf8' }
  );

  const files = new Set(diff.split('\0').filter(Boolean));

  if (
    files.has('package.json') &&
    onlyAddsUnrelatedScripts(
      readManifest(ancestor, 'package.json'),
      readManifest(head, 'package.json')
    )
  ) {
    files.delete('package.json');
  }

  const areas = affectedAreas(
    [...files],
    repository,
    files.has(manifest)
      ? [readManifest(ancestor, manifest), readManifest(head, manifest)]
      : undefined
  );

  console.log(`areas=${JSON.stringify(areas)}`);
}
