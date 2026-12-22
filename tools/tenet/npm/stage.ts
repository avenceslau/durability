import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import npm from './package.json' with { type: 'json' };

const metadata = execFileSync(
  'cargo',
  ['metadata', '--locked', '--no-deps', '--format-version', '1'],
  { encoding: 'utf8' }
);
const { version } = JSON.parse(metadata).packages[0];
if (version !== npm.version) {
  throw new Error(
    `Tenet version mismatch: npm ${npm.version}, Cargo ${version}`
  );
}

const output = 'target/npm';
const executableMode = 0o755;
rmSync(output, { recursive: true, force: true });
for (const target of [
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64',
  'linux-x64',
  'win32-x64',
]) {
  const executable = target === 'win32-x64' ? 'tenet.exe' : 'tenet';
  const source = `target/native/${target}/${executable}`;
  const directory = `${output}/bin/${target}`;
  const binary = `${directory}/${executable}`;
  if (!statSync(source).size) {
    throw new Error(`Empty binary: ${source}`);
  }

  mkdirSync(directory, { recursive: true });
  copyFileSync(source, binary);
  chmodSync(binary, executableMode);
}

const launcher = readFileSync('npm/launcher.ts', 'utf8');
writeFileSync(`${output}/tenet.js`, stripTypeScriptTypes(launcher), {
  mode: executableMode,
});

const guide = readFileSync(
  '../../docs/src/content/docs/tenet/index.md',
  'utf8'
);
const readme = guide
  .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/u, '# Tenet\n')
  .replace(/\]\(\/(?!\/)/gu, '](https://durability.build/');
writeFileSync(`${output}/README.md`, readme);
copyFileSync('../../LICENSE', `${output}/LICENSE`);

const manifest = {
  name: '@durability/tenet',
  version,
  description: 'Check Cloudflare Workers RPC APIs for breaking changes',
  license: 'ISC',
  homepage: 'https://durability.build/tenet/',
  repository: {
    type: 'git',
    url: 'git+https://github.com/avenceslau/durability.git',
    directory: 'tools/tenet',
  },
  type: 'module',
  engines: { node: '>=22' },
  bin: { tenet: 'tenet.js' },
};
writeFileSync(
  `${output}/package.json`,
  JSON.stringify(manifest, null, 2) + '\n'
);
