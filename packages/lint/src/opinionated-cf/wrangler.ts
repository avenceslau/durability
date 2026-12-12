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

type JsonPrimitive = string | number | boolean | null;

type JsonValue = JsonPrimitive | JsonObject | JsonValue[];

type JsonObject = { [key: string]: JsonValue | undefined };

type ParsedWranglerConfig = {
  isPagesOnly: boolean;
  localDurableObjectClasses: Set<string>;
  main: string | undefined;
  name: string | undefined;
};

type TomlDurableObjectBinding = {
  className?: string;
  scriptName?: string;
};

const skippedDirectoryNames = new Set([
  'build',
  'coverage',
  'dist',
  'node_modules',
]);

const sourceExtensions = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
];

const COMMENT_MARKER_CHARS = 2;

export const canonicalPath = (targetPath: string): string => {
  const resolved = resolve(targetPath);

  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
};

type DoubleQuoteState = {
  isEscaped: boolean;
  isInsideDoubleQuote: boolean;
};

const advanceDoubleQuoteState = (
  state: DoubleQuoteState,
  character: string
) => {
  if (state.isEscaped) {
    state.isEscaped = false;
  } else if (character === '\\') {
    state.isEscaped = true;
  } else if (character === '"') {
    state.isInsideDoubleQuote = false;
  }
};

const stripJsonc = (raw: string): string => {
  let stripped = '';

  const quoteState: DoubleQuoteState = {
    isEscaped: false,
    isInsideDoubleQuote: false,
  };

  let index = 0;

  while (index < raw.length) {
    const character = raw[index] ?? '';
    const nextCharacter = raw[index + 1] ?? '';

    if (quoteState.isInsideDoubleQuote) {
      stripped += character;
      advanceDoubleQuoteState(quoteState, character);
      index += 1;

      continue;
    }

    if (character === '"') {
      quoteState.isInsideDoubleQuote = true;
      stripped += character;
      index += 1;

      continue;
    }

    if (character === '/' && nextCharacter === '/') {
      index += COMMENT_MARKER_CHARS;

      while (index < raw.length && raw[index] !== '\n') {
        index += 1;
      }

      continue;
    }

    if (character === '/' && nextCharacter === '*') {
      index += COMMENT_MARKER_CHARS;

      while (
        index < raw.length &&
        !(raw[index] === '*' && raw[index + 1] === '/')
      ) {
        index += 1;
      }

      index += COMMENT_MARKER_CHARS;

      continue;
    }

    stripped += character;
    index += 1;
  }

  return stripped.replace(/,\s*([}\]])/g, '$1');
};

const isJsonObject = (
  candidate: JsonValue | undefined
): candidate is JsonObject =>
  typeof candidate === 'object' &&
  candidate !== null &&
  !Array.isArray(candidate);

const isStringValue = (candidate: JsonValue | undefined): candidate is string =>
  typeof candidate === 'string';

const addStringArray = (
  target: Set<string>,
  candidate: JsonValue | undefined
) => {
  if (!Array.isArray(candidate)) {
    return;
  }

  for (const item of candidate) {
    if (isStringValue(item) && item.length > 0) {
      target.add(item);
    }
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

  const name = isStringValue(parsed['name']) ? parsed['name'] : undefined;
  const main = isStringValue(parsed['main']) ? parsed['main'] : undefined;

  const isPagesOnly =
    isStringValue(parsed['pages_build_output_dir']) && main === undefined;

  const durableObjects = parsed['durable_objects'];

  if (
    isJsonObject(durableObjects) &&
    Array.isArray(durableObjects['bindings'])
  ) {
    for (const binding of durableObjects['bindings']) {
      if (!isJsonObject(binding)) {
        continue;
      }

      const className = binding['class_name'];
      const scriptName = binding['script_name'];

      const isLocal =
        !isStringValue(scriptName) ||
        scriptName.length === 0 ||
        (name !== undefined && scriptName === name);

      if (isLocal && isStringValue(className) && className.length > 0) {
        localDurableObjectClasses.add(className);
      }
    }
  }

  const migrations = parsed['migrations'];

  if (Array.isArray(migrations)) {
    for (const migration of migrations) {
      if (!isJsonObject(migration)) {
        continue;
      }

      addStringArray(localDurableObjectClasses, migration['new_classes']);
      addStringArray(
        localDurableObjectClasses,
        migration['new_sqlite_classes']
      );
    }
  }

  return {
    isPagesOnly,
    localDurableObjectClasses,
    main,
    name,
  };
};

const stripTomlComment = (line: string): string => {
  let isInsideSingleQuote = false;

  const quoteState: DoubleQuoteState = {
    isEscaped: false,
    isInsideDoubleQuote: false,
  };

  for (let index = 0; index < line.length; index += 1) {
    const character = line[index] ?? '';

    if (quoteState.isInsideDoubleQuote) {
      advanceDoubleQuoteState(quoteState, character);

      continue;
    }

    if (isInsideSingleQuote) {
      if (character === "'") {
        isInsideSingleQuote = false;
      }

      continue;
    }

    if (character === '"') {
      quoteState.isInsideDoubleQuote = true;
    } else if (character === "'") {
      isInsideSingleQuote = true;
    } else if (character === '#') {
      return line.slice(0, index);
    }
  }

  return line;
};

const parseTomlStringValue = (raw: string): string | undefined => {
  const trimmed = raw.trim();

  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }

  return undefined;
};

const parseTomlStringList = (raw: string): string[] => {
  const matches = raw.matchAll(/["']([^"']+)["']/g);
  const quotedStrings: string[] = [];

  for (const [, matchedItem] of matches) {
    if (matchedItem) {
      quotedStrings.push(matchedItem);
    }
  }

  return quotedStrings;
};

const extractBracketedSection = (
  line: string,
  open: string,
  close: string
): string | undefined => {
  if (!line.startsWith(open)) {
    return undefined;
  }

  const end = line.indexOf(close, open.length);

  return end > open.length ? line.slice(open.length, end).trim() : undefined;
};

const parseTomlHeader = (
  line: string
): { isArrayTable: boolean; section: string } | undefined => {
  if (line.startsWith('[[')) {
    const arraySection = extractBracketedSection(line, '[[', ']]');

    return arraySection !== undefined
      ? { isArrayTable: true, section: arraySection }
      : undefined;
  }

  const tableSection = extractBracketedSection(line, '[', ']');

  return tableSection !== undefined
    ? { isArrayTable: false, section: tableSection }
    : undefined;
};

const parseTomlWranglerConfig = (raw: string): ParsedWranglerConfig => {
  const localDurableObjectClasses = new Set<string>();
  const bindings: TomlDurableObjectBinding[] = [];
  let currentSection = '';
  let currentBinding: TomlDurableObjectBinding | undefined;
  let main: string | undefined;
  let name: string | undefined;
  let pagesBuildOutputDir: string | undefined;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();

    if (line.length === 0) {
      continue;
    }

    const header = parseTomlHeader(line);

    if (header) {
      currentSection = header.section;

      if (
        header.isArrayTable &&
        currentSection === 'durable_objects.bindings'
      ) {
        currentBinding = {};
        bindings.push(currentBinding);
      } else {
        currentBinding = undefined;
      }

      continue;
    }

    const equalsIndex = line.indexOf('=');

    if (equalsIndex === -1) {
      continue;
    }

    const key = line.slice(0, equalsIndex).trim();
    const rawValue = line.slice(equalsIndex + 1).trim();

    if (currentSection === '') {
      const stringValue = parseTomlStringValue(rawValue);

      if (key === 'name' && stringValue !== undefined) {
        name = stringValue;
      } else if (key === 'main' && stringValue !== undefined) {
        main = stringValue;
      } else if (
        key === 'pages_build_output_dir' &&
        stringValue !== undefined
      ) {
        pagesBuildOutputDir = stringValue;
      }

      continue;
    }

    if (currentSection === 'durable_objects.bindings' && currentBinding) {
      const stringValue = parseTomlStringValue(rawValue);

      if (key === 'class_name' && stringValue !== undefined) {
        currentBinding.className = stringValue;
      } else if (key === 'script_name' && stringValue !== undefined) {
        currentBinding.scriptName = stringValue;
      }

      continue;
    }

    if (
      currentSection === 'migrations' &&
      (key === 'new_classes' || key === 'new_sqlite_classes')
    ) {
      for (const className of parseTomlStringList(rawValue)) {
        localDurableObjectClasses.add(className);
      }
    }
  }

  for (const binding of bindings) {
    const isLocal =
      !binding.scriptName ||
      (name !== undefined && binding.scriptName === name);

    if (isLocal && binding.className) {
      localDurableObjectClasses.add(binding.className);
    }
  }

  return {
    isPagesOnly: pagesBuildOutputDir !== undefined && main === undefined,
    localDurableObjectClasses,
    main,
    name,
  };
};

export const resolveModuleFile = (basePath: string): string | undefined => {
  if (existsSync(basePath)) {
    try {
      if (statSync(basePath).isFile()) {
        return basePath;
      }
    } catch {
      return undefined;
    }
  }

  for (const extension of sourceExtensions) {
    const candidate = `${basePath}${extension}`;

    if (existsSync(candidate)) {
      return candidate;
    }
  }

  for (const extension of sourceExtensions) {
    const candidate = join(basePath, `index${extension}`);

    if (existsSync(candidate)) {
      return candidate;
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

    if (stopDirectory && current === stopDirectory) {
      return undefined;
    }

    const parent = dirname(current);

    if (parent === current) {
      return undefined;
    }

    current = parent;
  }
};

const sortedVisibleEntries = (directory: string): string[] => {
  try {
    return readdirSync(directory)
      .filter(
        (entry) => !entry.startsWith('.') && !skippedDirectoryNames.has(entry)
      )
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

  const defaultCandidates = [
    join(worker.directory, 'src', 'index'),
    join(worker.directory, 'index'),
  ];

  for (const candidate of defaultCandidates) {
    const resolved = resolveModuleFile(candidate);

    if (resolved) {
      return canonicalPath(resolved);
    }
  }

  const findFirstSource = (directory: string): string | undefined => {
    for (const entry of sortedVisibleEntries(directory)) {
      const entryPath = join(directory, entry);

      let stats;

      try {
        stats = statSync(entryPath);
      } catch {
        continue;
      }

      if (stats.isFile() && sourceExtensions.includes(extname(entry))) {
        return entryPath;
      }

      if (stats.isDirectory()) {
        const nested = findFirstSource(entryPath);

        if (nested) {
          return nested;
        }
      }
    }

    return undefined;
  };

  const firstSourceFile = findFirstSource(worker.directory);

  return firstSourceFile ? canonicalPath(firstSourceFile) : undefined;
};

export const pathSegments = (
  fromDirectory: string,
  toDirectory: string
): string[] => {
  const rel = relative(
    canonicalPath(fromDirectory),
    canonicalPath(toDirectory)
  );

  if (rel === '' || rel === '.') {
    return [];
  }

  return rel.split(sep).filter((segment) => segment.length > 0);
};
