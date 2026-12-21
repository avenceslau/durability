import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

type Comparison = {
  base: string;
  head: string;
  options: string[];
};

const ambient = [
  'node_modules',
  'tsconfig.json',
  'jsconfig.json',
  'package.json',
];

function checkMetadata(path: string) {
  // Tenet walks hidden directories too; Git metadata must not supply TS.
  const entries = readdirSync(path, { recursive: true, withFileTypes: true });

  if (
    entries.some(
      (entry) => entry.isSymbolicLink() || /\.tsx?$/.test(entry.name)
    )
  ) {
    throw new Error('Potential sources inside Git metadata');
  }
}

function checkReferences(name: string, bytes: Buffer) {
  if (!/\.(?:[cm]?[jt]sx?|jsonc?|ya?ml)$/.test(name)) {
    return;
  }

  // A terminal ".." in a path such as tsconfig's baseUrl also traverses a parent.
  const source = bytes.toString().replace(/["'`/]\.\.(?=["'`])/g, '$&/');

  if (
    /["'`]\/|\.\.\\|\\[ux/]|\.git\//.test(source) ||
    source.includes('../'.repeat(name.split(sep).length)) ||
    /\.\.\/(?:[^/\s"']+\/)+\.\.\//.test(source) ||
    source.includes('\uFFFD')
  ) {
    throw new Error('Potential external reference');
  }
}

function checkout(directory: string) {
  const root = realpathSync.native(directory);

  if (
    root !== resolve(directory) ||
    root.split(sep).includes('node_modules') ||
    /[*?[\]]/.test(directory) ||
    directory.split(sep).includes('node_modules')
  ) {
    throw new Error('Ambiguous directory');
  }

  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
      {
        cwd: root,
        stdio: ['ignore', 'pipe', 'ignore'],
        encoding: 'utf8',
        timeout: 5000,
      }
    ).trimEnd();

  if (
    git('rev-parse', '--show-toplevel') !== root ||
    git(
      'status',
      '--porcelain',
      '--untracked-files=normal',
      '--ignore-submodules=none'
    ) ||
    /^[a-zS] /m.test(git('ls-files', '-v'))
  ) {
    throw new Error('Not a clean Git root');
  }

  for (let parent = dirname(root); ; parent = dirname(parent)) {
    if (ambient.some((name) => existsSync(join(parent, name)))) {
      throw new Error('Ambient project configuration');
    }

    if (dirname(parent) === parent) {
      break;
    }
  }

  const hash = createHash('sha256');
  hash.update(git('rev-parse', '--verify', 'HEAD^{tree}'));

  // Git alone misses ignored declarations, installed dependencies, checkout
  // filters and changes hidden by index flags. Hash what Tenet actually reads.
  function visit(path: string) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const file = join(path, entry.name);

      const isRootGitEntry = entry.name === '.git' && path === root;

      if (isRootGitEntry && entry.isDirectory()) {
        checkMetadata(file);
        continue;
      }

      if (isRootGitEntry && entry.isFile()) {
        continue;
      }

      if (entry.name === '.git' || entry.name.includes('\uFFFD')) {
        throw new Error('Ambiguous checkout');
      }

      const name = relative(root, file);
      hash.update(JSON.stringify(name));

      if (entry.isDirectory()) {
        hash.update('directory');
        visit(file);
        continue;
      }

      if (!entry.isFile()) {
        const kind = entry.isSymbolicLink() ? 'symlink' : 'special file';
        process.stderr.write(
          `Tenet cache bypassed: checkout contains a ${kind}. Running locally.\n`
        );

        throw new Error('Linked or special file');
      }

      const bytes = readFileSync(file);
      checkReferences(name, bytes);

      hash.update('file');
      hash.update(createHash('sha256').update(bytes).digest());
    }
  }

  visit(root);

  return hash.digest('hex');
}

export function identity(
  binary: string,
  input: Comparison,
  repository: string
) {
  if (
    !isAbsolute(binary) ||
    process.env.RUST_LOG ||
    process.env.LD_PRELOAD ||
    process.env.LD_LIBRARY_PATH ||
    process.env.GIT_DIR ||
    process.env.GIT_INDEX_FILE ||
    process.env.GIT_WORK_TREE
  ) {
    return null;
  }

  try {
    accessSync(binary, constants.X_OK);

    const inputs = [
      'tenet-json-v1',
      repository,
      process.platform,
      process.arch,
      createHash('sha256').update(readFileSync(binary)).digest('hex'),
      input,
      checkout(input.base),
      checkout(input.head),
    ];

    return createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
  } catch {
    return null;
  }
}
