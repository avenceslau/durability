import { execFileSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import { basename, dirname, relative, resolve } from 'node:path';
import ts from 'typescript';

const repository = resolve(import.meta.dirname, '../../..');
const specs = 'packages/durability/specs';
const source = 'packages/durability/src';

const shared = new Set([
  '.github/workflows/ci.yaml',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'packages/durability/package.json',
  'packages/durability/tsconfig.json',
  `${specs}/tsconfig.json`,
]);

export function models(root = repository) {
  const files = globSync(`${specs}/*/*.tla.ts`, { cwd: root }).sort();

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

    const dependency = relative(root, resolvedModule.resolvedFileName);

    if (
      !dependency.startsWith('..') &&
      !dependency.split('/').includes('node_modules')
    ) {
      yield dependency;
    }
  }
}

// Protocol models need implementation roots even when they import no runtime code.
const implementations = new Map([
  ['retries', ['utils.ts']],
  ['operations', ['operations', 'alarms', 'memoize']],
]);

export function affectedAreas(files: string[], root = repository) {
  const areas = models(root);
  const changed = new Set(files);
  const dependencies = new Map<string, string[]>();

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

      for (const path of paths) {
        reachable.add(path);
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
      }).filter(production)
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

  // Treat renames as deletion plus addition so both owners are considered.
  const diff = execFileSync(
    'git',
    ['diff', '--name-only', '--no-renames', '-z', `${base}...${head}`, '--'],
    { encoding: 'utf8' }
  );

  const areas = affectedAreas(diff.split('\0').filter(Boolean));
  console.log(`areas=${JSON.stringify(areas)}`);
}
