import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';

export const wranglerConfigFilenames = [
  'wrangler.jsonc',
  'wrangler.json',
  'wrangler.toml',
] as const;

export type WranglerConfigInfo = {
  configPath: string;
  directory: string;
  isPagesOnly: boolean;
  localDurableObjectClasses: Set<string>;
  mainPath: string | undefined;
  name: string | undefined;
};

type JsonValue = string | number | boolean | null | JsonObject | JsonValue[];

type JsonObject = { [key: string]: JsonValue | undefined };

type ParsedWranglerConfig = {
  isPagesOnly: boolean;
  localDurableObjectClasses: Set<string>;
  main: string | undefined;
  name: string | undefined;
};

const skippedDirs = new Set(['build', 'coverage', 'dist', 'node_modules']);

const sourceExts = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
];

export const canonicalPath = (targetPath: string): string => {
  const resolved = resolve(targetPath);

  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
};

// Matches JSON strings verbatim so comments inside URLs are preserved, and strips // and /* */ comments.
const stripJsonc = (raw: string): string =>
  raw
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (match) =>
      match.startsWith('"') ? match : ''
    )
    .replace(/,\s*([}\]])/g, '$1');

const isJsonObject = (v: JsonValue | undefined): v is JsonObject =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isStr = (v: JsonValue | undefined): v is string => typeof v === 'string';

const addLocalBinding = (
  target: Set<string>,
  className: string | undefined,
  scriptName: string | undefined,
  workerName: string | undefined
) => {
  const isLocal =
    !scriptName || (workerName !== undefined && scriptName === workerName);

  if (isLocal && className) {
    target.add(className);
  }
};

const parseJsonWranglerConfig = (raw: string): ParsedWranglerConfig => {
  const localDurableObjectClasses = new Set<string>();
  const parsed: JsonValue = JSON.parse(stripJsonc(raw));

  if (!isJsonObject(parsed)) {
    return {
      isPagesOnly: false,
      localDurableObjectClasses,
      main: undefined,
      name: undefined,
    };
  }

  const name = isStr(parsed['name']) ? parsed['name'] : undefined;
  const main = isStr(parsed['main']) ? parsed['main'] : undefined;
  const isPagesOnly = isStr(parsed['pages_build_output_dir']) && !main;
  const durableObjects = parsed['durable_objects'];

  if (
    isJsonObject(durableObjects) &&
    Array.isArray(durableObjects['bindings'])
  ) {
    for (const binding of durableObjects['bindings']) {
      if (!isJsonObject(binding)) {
        continue;
      }

      const className = isStr(binding['class_name'])
        ? binding['class_name']
        : undefined;

      const scriptName = isStr(binding['script_name'])
        ? binding['script_name']
        : undefined;

      addLocalBinding(localDurableObjectClasses, className, scriptName, name);
    }
  }

  if (Array.isArray(parsed['migrations'])) {
    for (const migration of parsed['migrations']) {
      if (!isJsonObject(migration)) {
        continue;
      }

      for (const field of ['new_classes', 'new_sqlite_classes']) {
        const list = migration[field];

        if (!Array.isArray(list)) {
          continue;
        }

        for (const item of list) {
          if (isStr(item) && item) {
            localDurableObjectClasses.add(item);
          }
        }
      }
    }
  }

  return { isPagesOnly, localDurableObjectClasses, main, name };
};

const stripTomlComment = (line: string): string =>
  line.replace(/"(?:\\.|[^"\\])*"|'[^']*'|#.*$/g, (match) =>
    match.startsWith('#') ? '' : match
  );

const unquoteToml = (raw: string): string | undefined => {
  const trimmed = raw.trim();

  return (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ? trimmed.slice(1, -1)
    : undefined;
};

const parseTomlHeader = (
  line: string
): { isArrayTable: boolean; section: string } | undefined => {
  if (line.startsWith('[[')) {
    const end = line.indexOf(']]', 2);

    return end > 2
      ? { isArrayTable: true, section: line.slice(2, end).trim() }
      : undefined;
  }

  if (line.startsWith('[')) {
    const end = line.indexOf(']', 1);

    return end > 1
      ? { isArrayTable: false, section: line.slice(1, end).trim() }
      : undefined;
  }

  return undefined;
};

const parseTomlWranglerConfig = (raw: string): ParsedWranglerConfig => {
  const localDurableObjectClasses = new Set<string>();
  const bindings: { className?: string; scriptName?: string }[] = [];
  let section = '';
  let binding: { className?: string; scriptName?: string } | undefined;
  let main: string | undefined;
  let name: string | undefined;
  let pagesDir: string | undefined;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();

    if (!line) {
      continue;
    }

    const header = parseTomlHeader(line);

    if (header) {
      section = header.section;
      binding =
        header.isArrayTable && section === 'durable_objects.bindings'
          ? {}
          : undefined;

      if (binding) {
        bindings.push(binding);
      }

      continue;
    }

    const eq = line.indexOf('=');

    if (eq === -1) {
      continue;
    }

    const key = line.slice(0, eq).trim();
    const rawVal = line.slice(eq + 1).trim();
    const strVal = unquoteToml(rawVal);

    if (section === '' && strVal !== undefined) {
      if (key === 'name') {
        name = strVal;
      } else if (key === 'main') {
        main = strVal;
      } else if (key === 'pages_build_output_dir') {
        pagesDir = strVal;
      }
    } else if (section === 'durable_objects.bindings' && binding && strVal) {
      if (key === 'class_name') {
        binding.className = strVal;
      } else if (key === 'script_name') {
        binding.scriptName = strVal;
      }
    } else if (
      section === 'migrations' &&
      (key === 'new_classes' || key === 'new_sqlite_classes')
    ) {
      for (const [, className] of rawVal.matchAll(/["']([^"']+)["']/g)) {
        if (className) {
          localDurableObjectClasses.add(className);
        }
      }
    }
  }

  for (const entry of bindings) {
    addLocalBinding(
      localDurableObjectClasses,
      entry.className,
      entry.scriptName,
      name
    );
  }

  return {
    isPagesOnly: pagesDir !== undefined && !main,
    localDurableObjectClasses,
    main,
    name,
  };
};

export const resolveModuleFile = (basePath: string): string | undefined => {
  try {
    if (existsSync(basePath) && statSync(basePath).isFile()) {
      return basePath;
    }
  } catch {
    return undefined;
  }

  for (const ext of sourceExts) {
    if (existsSync(`${basePath}${ext}`)) {
      return `${basePath}${ext}`;
    }
  }

  for (const ext of sourceExts) {
    const indexPath = join(basePath, `index${ext}`);

    if (existsSync(indexPath)) {
      return indexPath;
    }
  }

  return undefined;
};

export const readWranglerConfig = (
  directory: string
): WranglerConfigInfo | undefined => {
  for (const filename of wranglerConfigFilenames) {
    const configPath = join(directory, filename);

    if (!existsSync(configPath)) {
      continue;
    }

    let parsed: ParsedWranglerConfig = {
      isPagesOnly: false,
      localDurableObjectClasses: new Set<string>(),
      main: undefined,
      name: undefined,
    };

    try {
      const raw = readFileSync(configPath, 'utf8');

      parsed =
        filename === 'wrangler.toml'
          ? parseTomlWranglerConfig(raw)
          : parseJsonWranglerConfig(raw);
    } catch {
      // Malformed config still marks the directory as a Worker directory.
    }

    const mainPath = parsed.main
      ? canonicalPath(
          resolveModuleFile(resolve(directory, parsed.main)) ??
            resolve(directory, parsed.main)
        )
      : undefined;

    return {
      configPath: canonicalPath(configPath),
      directory: canonicalPath(directory),
      isPagesOnly: parsed.isPagesOnly,
      localDurableObjectClasses: parsed.localDurableObjectClasses,
      mainPath,
      name: parsed.name,
    };
  }

  return undefined;
};

export const findNearestWranglerConfig = (
  filePath: string,
  stopAt?: string
): WranglerConfigInfo | undefined => {
  let current = dirname(canonicalPath(filePath));
  const stopDirectory = stopAt ? canonicalPath(stopAt) : undefined;

  while (true) {
    const config = readWranglerConfig(current);

    if (config && !config.isPagesOnly) {
      return config;
    }

    const parent = dirname(current);

    if (parent === current || (stopDirectory && current === stopDirectory)) {
      return undefined;
    }

    current = parent;
  }
};

const sortedVisibleEntries = (directory: string): string[] => {
  try {
    return readdirSync(directory)
      .filter((entry) => !entry.startsWith('.') && !skippedDirs.has(entry))
      .sort();
  } catch {
    return [];
  }
};

export const discoverWorkersInRoot = (
  rootDirectory: string
): WranglerConfigInfo[] => {
  const root = canonicalPath(rootDirectory);

  if (!existsSync(root)) {
    return [];
  }

  const workers: WranglerConfigInfo[] = [];

  const walk = (directory: string) => {
    const config = readWranglerConfig(directory);

    if (config && !config.isPagesOnly) {
      workers.push(config);
    }

    for (const entry of sortedVisibleEntries(directory)) {
      const entryPath = join(directory, entry);

      try {
        if (statSync(entryPath).isDirectory()) {
          walk(entryPath);
        }
      } catch {
        continue;
      }
    }
  };

  walk(root);

  return workers;
};

export const canonicalWorkerEntrypoint = (
  worker: WranglerConfigInfo
): string | undefined => {
  if (worker.mainPath && existsSync(worker.mainPath)) {
    return canonicalPath(worker.mainPath);
  }

  for (const base of [
    join(worker.directory, 'src', 'index'),
    join(worker.directory, 'index'),
  ]) {
    const resolved = resolveModuleFile(base);

    if (resolved) {
      return canonicalPath(resolved);
    }
  }

  const findFirstSource = (directory: string): string | undefined => {
    for (const entry of sortedVisibleEntries(directory)) {
      const entryPath = join(directory, entry);

      try {
        const stats = statSync(entryPath);

        if (stats.isFile() && sourceExts.includes(extname(entry))) {
          return entryPath;
        }

        if (stats.isDirectory()) {
          const nested = findFirstSource(entryPath);

          if (nested) {
            return nested;
          }
        }
      } catch {
        continue;
      }
    }

    return undefined;
  };

  const first = findFirstSource(worker.directory);

  return first ? canonicalPath(first) : undefined;
};

export const pathSegments = (
  fromDirectory: string,
  toDirectory: string
): string[] => {
  const rel = relative(
    canonicalPath(fromDirectory),
    canonicalPath(toDirectory)
  );

  return rel === '' || rel === '.' ? [] : rel.split(sep).filter(Boolean);
};
