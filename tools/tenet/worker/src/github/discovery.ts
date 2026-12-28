import { parseTree, getNodeValue, type ParseError } from 'jsonc-parser';
import { posix } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import * as v from 'valibot';
import { GitHubError, type GitHubRevision } from '../../../github';
import { ImportResolver, nearest, type ModuleRequest } from './resolution';
import { compare, maxBodyBytes, type Revision } from '../runtime';

const maxConfigs = 12;
const maxNameLength = 512;
const maxFilesPerRevision = 256;
const name = v.pipe(v.string(), v.nonEmpty(), v.maxLength(maxNameLength));
const wrangler = v.object({
  name: v.optional(name),
  main: v.optional(name),
  tsconfig: v.optional(name),
  services: v.optional(
    v.array(
      v.object({
        binding: name,
        service: name,
        entrypoint: v.optional(name),
      })
    ),
    []
  ),
  durable_objects: v.optional(
    v.object({
      bindings: v.array(
        v.object({
          name,
          class_name: name,
          script_name: v.optional(name),
        })
      ),
    })
  ),
  env: v.optional(v.object({})),
  assets: v.optional(v.object({ directory: v.optional(name) })),
});

export type RpcClass = {
  file_path: string;
  name: string;
  methods: string[];
};

type Declaration = RpcClass & {
  kind: 'WorkerEntrypoint' | 'DurableObject';
  line: number | null;
};

type Module = {
  classes: Declaration[];
  imports: ModuleRequest[];
};

export type Worker = {
  config: string;
  packageRoot: string;
  name?: string;
  entrypoint?: string;
  tsconfig?: string;
  services: v.InferOutput<typeof wrangler>['services'];
  objects: NonNullable<
    v.InferOutput<typeof wrangler>['durable_objects']
  >['bindings'];
  discovered: Declaration[];
  analyzed: RpcClass[];
  gaps: string[];
};

function parseJsonConfig(text: string) {
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { allowTrailingComma: true });
  if (!tree || errors.length) {
    return null;
  }
  return getNodeValue(tree);
}

async function readConfig(source: GitHubRevision, path: string) {
  if (path.endsWith('.ts')) {
    return 'executable configuration not evaluated';
  }

  try {
    const text = await source.read(path);
    if (new TextEncoder().encode(text).length > maxBodyBytes) {
      return 'exceeds 128 KiB';
    }

    const config = path.endsWith('.toml')
      ? parseToml(text, { maxDepth: 32 })
      : parseJsonConfig(text);
    const settings = v.safeParse(wrangler, config);
    return settings.success
      ? settings.output
      : 'invalid Wrangler configuration or bindings';
  } catch (error) {
    return error instanceof GitHubError
      ? error.message
      : 'Invalid configuration';
  }
}

export async function discover(source: GitHubRevision) {
  const workers: Worker[] = [];
  const gaps: string[] = [];
  if (source.skipped.length) {
    gaps.push(`Skipped ${source.skipped.length} symlinks or submodules`);
  }
  if (source.configs.length > maxConfigs) {
    gaps.push(
      `Only reading ${maxConfigs} of ${source.configs.length} configurations`
    );
  }
  for (const config of source.configs.slice(0, maxConfigs)) {
    const settings = await readConfig(source, config);
    if (typeof settings === 'string') {
      gaps.push(`${config}: ${settings}`);
      continue;
    }

    const { main, name, tsconfig, services, durable_objects, env, assets } =
      settings;
    if (!main && !env && assets?.directory?.trim()) {
      const directory = posix.dirname(config);
      if (
        source.paths.some(
          (path) =>
            posix.dirname(path) === directory &&
            posix.basename(path).startsWith('vite.config.')
        )
      ) {
        gaps.push(`${config}: Vite configuration not evaluated`);
      }
      continue;
    }
    const worker: Worker = {
      config,
      packageRoot: posix.dirname(
        nearest(source, config, 'package.json') ?? config
      ),
      name,
      services,
      objects: durable_objects?.bindings ?? [],
      discovered: [],
      analyzed: [],
      gaps: [],
    };
    workers.push(worker);
    if (env) {
      worker.gaps.push('Named environments not analyzed');
    }
    if (!main || posix.isAbsolute(main) || main.endsWith('/')) {
      worker.gaps.push(
        'Expected static repository-relative main; no config execution'
      );
      continue;
    }
    if (tsconfig) {
      const path = posix.join(posix.dirname(config), tsconfig);
      if (posix.isAbsolute(tsconfig) || !source.has(path)) {
        worker.gaps.push(`Invalid or missing Wrangler tsconfig: ${tsconfig}`);
        continue;
      }
      worker.tsconfig = path;
    }
    worker.entrypoint = posix.join(posix.dirname(config), main);
    if (!source.has(worker.entrypoint)) {
      worker.gaps.push(`Missing entrypoint: ${worker.entrypoint}`);
    }
  }
  return {
    repository: source.repository,
    sha: source.sha,
    url: source.url,
    reason: source.reason,
    configs: source.configs,
    workers,
    gaps,
  };
}

export async function load(
  source: GitHubRevision,
  worker: Worker
): Promise<Revision | undefined> {
  const root = worker.entrypoint;
  if (!root || !source.has(root)) {
    return;
  }
  const resolver = new ImportResolver(source, worker.tsconfig);
  const bindings = worker.objects
    .filter((binding) => !binding.script_name)
    .map((binding) => binding.class_name);
  const pending = new Set([root]);
  const files: [string, string][] = [];
  let bytes = 0;
  for (const path of pending) {
    let text;
    try {
      text = await source.read(path);
    } catch (error) {
      worker.gaps.push(
        `${path}: ${error instanceof GitHubError ? error.message : 'Read failed'}`
      );
      return;
    }
    files.push([path, text]);
    const input = new TextEncoder().encode(
      JSON.stringify([path, text, path === root ? bindings : []])
    );
    bytes += input.length;
    if (bytes > maxBodyBytes || files.length > maxFilesPerRevision) {
      worker.gaps.push(
        `Source exceeds 128 KiB or ${maxFilesPerRevision} files`
      );
      return;
    }

    const inspection = await compare(input, 'inspect').json<
      Module | { error: string }
    >();
    if ('error' in inspection) {
      worker.gaps.push(`${path}: ${inspection.error}`);
      return;
    }

    worker.discovered.push(...inspection.classes);
    if (
      /\.m?js$/.test(path) &&
      inspection.classes.some((rpc) => rpc.methods.length)
    ) {
      worker.gaps.push(
        `${path}: JavaScript methods have no explicit signatures`
      );
      return;
    }
    try {
      for (const request of inspection.imports) {
        pending.add(await resolver.resolve(path, request));
      }
    } catch (error) {
      worker.gaps.push(
        `${path}: ${error instanceof Error ? error.message : 'Import resolution failed'}`
      );
      return;
    }
  }
  return { entrypoints: [root], files, resolutions: resolver.resolutions };
}
