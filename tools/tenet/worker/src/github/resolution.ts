import { parse, type ParseError } from 'jsonc-parser';
import { posix } from 'node:path';
import * as v from 'valibot';
import type { GitHubRevision } from '../../../github';

const maxTargetsPerAlias = 16;
const maxMetadataCodeUnits = 64 * 1024;
const maxWorkspacePackages = 16;
const maxConfigDepth = 8;
const maxSpecifierCodeUnits = 512;
const scopedPackageSegments = 2;

const dependencies = v.record(v.string(), v.string());
const exportTarget = v.union([v.string(), dependencies]);
const manifest = v.object({
  name: v.optional(v.string()),
  dependencies: v.optional(dependencies),
  devDependencies: v.optional(dependencies),
  exports: v.optional(
    v.union([v.string(), v.record(v.string(), exportTarget)])
  ),
  types: v.optional(v.string()),
  typings: v.optional(v.string()),
  module: v.optional(v.string()),
  main: v.optional(v.string()),
});
const config = v.object({
  extends: v.optional(v.string()),
  compilerOptions: v.optional(
    v.object({
      baseUrl: v.optional(v.string()),
      paths: v.optional(
        v.record(
          v.string(),
          v.pipe(
            v.array(v.string()),
            v.nonEmpty(),
            v.maxLength(maxTargetsPerAlias)
          )
        )
      ),
      moduleSuffixes: v.optional(v.never()),
      rootDirs: v.optional(v.never()),
    })
  ),
});

type Package = v.InferOutput<typeof manifest>;

export function nearest(
  source: GitHubRevision,
  importer: string,
  file: string
) {
  let directory = posix.dirname(importer);
  while (true) {
    const path = posix.join(directory, file);
    if (source.has(path)) {
      return path;
    }
    if (directory === '.') {
      return;
    }
    directory = posix.dirname(directory);
  }
}

function relative(directory: string, target: string) {
  const path = posix.join(directory, target);
  if (
    !target ||
    posix.isAbsolute(target) ||
    path === '..' ||
    path.startsWith('../') ||
    /[\\%:?#]/.test(target)
  ) {
    throw new Error(`Invalid project path: ${target}`);
  }
  return path;
}

function candidates(path: string) {
  const jsExtension = '.js';
  if (path.endsWith(jsExtension)) {
    const stem = path.slice(0, -jsExtension.length);
    return ['.ts', '.tsx', '.d.ts', jsExtension].map((suffix) => stem + suffix);
  }
  if (/\.(?:tsx?|mjs)$/.test(path)) {
    return [path];
  }
  return ['.ts', '.tsx', '.d.ts', '.js', '.mjs'].flatMap((suffix) => [
    path + suffix,
    posix.join(path, `index${suffix}`),
  ]);
}

function packageTarget(pkg: Package, subpath: string) {
  const exports = pkg.exports;
  if (!exports) {
    return subpath === '.'
      ? (pkg.types ?? pkg.typings ?? pkg.module ?? pkg.main ?? 'index')
      : subpath;
  }
  if (typeof exports === 'string') {
    return subpath === '.' ? exports : undefined;
  }
  const entry = Object.keys(exports).some((key) => key.startsWith('.'))
    ? exports[subpath]
    : subpath === '.'
      ? exports
      : undefined;
  if (typeof entry === 'string' || !entry) {
    return entry;
  }
  const [condition, path] = Object.entries(entry)[0] ?? [];
  if (
    ['types', 'import', 'default'].includes(condition) &&
    typeof path === 'string'
  ) {
    return path;
  }
}

function matchPaths(paths: Record<string, string[]>, specifier: string) {
  if (Object.hasOwn(paths, specifier)) {
    return paths[specifier];
  }
  let matches: string[] = [];
  for (const [pattern, targets] of Object.entries(paths)) {
    const [prefix, suffix, extra] = pattern.split('*');
    if (extra !== undefined) {
      throw new Error(`Unsupported paths pattern: ${pattern}`);
    }
    if (
      suffix === undefined ||
      specifier.length < prefix.length + suffix.length ||
      !specifier.startsWith(prefix) ||
      !specifier.endsWith(suffix)
    ) {
      continue;
    }
    if (matches.length) {
      throw new Error(`Ambiguous paths patterns: ${specifier}`);
    }
    const part = specifier.slice(
      prefix.length,
      specifier.length - suffix.length
    );
    matches = targets.map((path) => path.replace('*', () => part));
  }
  return matches;
}

export type ModuleRequest = {
  specifier: string;
  candidates: { Ok: string[] } | { Err: string };
};

export class ImportResolver {
  readonly resolutions: [string, string, string][] = [];
  private readonly manifests = new Map<string, Package>();
  private readonly configs = new Map<string, v.InferOutput<typeof config>>();

  constructor(
    private readonly source: GitHubRevision,
    private readonly wranglerTsconfig?: string
  ) {}

  private async metadata(path: string) {
    const text = await this.source.read(path);
    if (text.length > maxMetadataCodeUnits) {
      throw new Error(`Project metadata too large: ${path}`);
    }
    return text;
  }

  private async manifest(path: string) {
    const cached = this.manifests.get(path);
    if (cached) {
      return cached;
    }
    const pkg = v.safeParse(manifest, JSON.parse(await this.metadata(path)));
    if (!pkg.success) {
      throw new Error(`Unsupported package manifest: ${path}`);
    }
    this.manifests.set(path, pkg.output);
    return pkg.output;
  }

  private async workspacePackage(name: string) {
    const manifests = this.source.paths.filter((file) =>
      /^packages\/[^/]+\/package\.json$/.test(file)
    );
    if (manifests.length > maxWorkspacePackages) {
      throw new Error(`More than ${maxWorkspacePackages} workspace packages`);
    }
    const matches = [];
    for (const file of manifests) {
      if ((await this.manifest(file)).name === name) {
        matches.push(file);
      }
    }
    if (matches.length !== 1) {
      throw new Error(`Missing or ambiguous workspace package: ${name}`);
    }
    return matches[0];
  }

  private async packagePath(importer: string, specifier: string) {
    const parts = specifier.split('/');
    const segments = specifier.startsWith('@') ? scopedPackageSegments : 1;
    const name = parts.splice(0, segments).join('/');
    const owner = nearest(this.source, importer, 'package.json');
    if (!owner) {
      return;
    }
    const local = await this.manifest(owner);
    const version = local.dependencies?.[name] ?? local.devDependencies?.[name];
    if (
      local.name !== name &&
      !['workspace:*', 'workspace:^', 'workspace:~'].includes(version ?? '')
    ) {
      return;
    }
    const path =
      local.name === name ? owner : await this.workspacePackage(name);
    const pkg = await this.manifest(path);
    const target = packageTarget(
      pkg,
      parts.length ? `./${parts.join('/')}` : '.'
    );
    if (
      !target ||
      target.split('/').includes('..') ||
      (pkg.exports && !target.startsWith('./'))
    ) {
      throw new Error(`Unsupported package export: ${specifier}`);
    }
    return relative(posix.dirname(path), target);
  }

  private async tsconfig(path: string) {
    const cached = this.configs.get(path);
    if (cached) {
      return cached;
    }
    const errors: ParseError[] = [];
    const json = parse(await this.metadata(path), errors, {
      allowTrailingComma: true,
    });
    const settings = v.safeParse(config, json);
    if (errors.length || !settings.success) {
      throw new Error(`Invalid or unsupported tsconfig: ${path}`);
    }
    this.configs.set(path, settings.output);
    return settings.output;
  }

  private async compilerOptions(importer: string) {
    let path =
      this.wranglerTsconfig ?? nearest(this.source, importer, 'tsconfig.json');
    const seen = new Set<string>();
    let base: string | undefined;
    let aliases:
      | { directory: string; paths: Record<string, string[]> }
      | undefined;
    while (path) {
      if (seen.has(path) || seen.size >= maxConfigDepth) {
        throw new Error('Cyclic or too deep tsconfig inheritance');
      }
      seen.add(path);
      const settings = await this.tsconfig(path);
      const options = settings.compilerOptions;
      const root = posix.dirname(path);
      if (options?.baseUrl !== undefined) {
        base ??= relative(root, options.baseUrl);
      }
      if (options?.paths) {
        aliases ??= { directory: root, paths: options.paths };
      }
      const parent = settings.extends;
      if (!parent) {
        break;
      }
      const file = parent.startsWith('.')
        ? relative(root, parent)
        : await this.packagePath(path, parent);
      if (!file) {
        throw new Error(`Unresolved tsconfig: ${parent}`);
      }
      path = file.endsWith('.json') ? file : `${file}.json`;
    }
    return { base, aliases };
  }

  private select(paths: string[], description: string) {
    const matches = paths.filter((path) => this.source.has(path));
    if (matches.length !== 1) {
      throw new Error(
        `${matches.length ? 'Ambiguous' : 'Missing'} ${description}`
      );
    }
    return matches[0];
  }

  async resolve(importer: string, request: ModuleRequest) {
    const { specifier } = request;
    const { base, aliases } = await this.compilerOptions(importer);
    if ('Ok' in request.candidates) {
      return this.select(request.candidates.Ok, `import: ${specifier}`);
    }
    if (
      specifier.length > maxSpecifierCodeUnits ||
      /[\\%:?#]/.test(specifier) ||
      specifier
        .split('/')
        .some((part) => !part || part === '.' || part === '..')
    ) {
      throw new Error(request.candidates.Err);
    }
    const exists = (path: string) => this.source.has(path);
    let paths = aliases
      ? matchPaths(aliases.paths, specifier).flatMap((target) =>
          candidates(relative(base ?? aliases.directory, target))
        )
      : [];
    if (base && !paths.some(exists)) {
      paths = candidates(relative(base, specifier));
    }
    if (!paths.some(exists)) {
      const packagePath = await this.packagePath(importer, specifier);
      paths = packagePath ? candidates(packagePath) : [];
    }

    const target = this.select(
      [...new Set(paths)],
      `package or paths import: ${specifier}`
    );
    this.resolutions.push([importer, specifier, target]);
    return target;
  }
}
