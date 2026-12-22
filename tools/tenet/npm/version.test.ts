import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

const crate = 'name = "tenet"\nversion = "0.0.1"\n';
const manifest = `[package]
# version = "0.0.1"
${crate}
[dependencies.other]
version = "0.0.1"
`;
const unrelatedEntry = '[[package]]\nname = "other"\nversion = "0.0.1"\n';
const entry = `[[package]]\n${crate}`;
const lock = `version = 4\n\n${unrelatedEntry}\n${entry}\n${unrelatedEntry}`;

function fixture(context: TestContext, cargo: string, locked: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'tenet-version-'));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'npm'));
  copyFileSync(
    new URL('./version.ts', import.meta.url),
    join(cwd, 'npm/version.ts')
  );
  writeFileSync(
    join(cwd, 'npm/package.json'),
    '{"type":"module","version":"0.1.0"}'
  );

  const toml = join(cwd, 'Cargo.toml');
  const lockfile = join(cwd, 'Cargo.lock');
  writeFileSync(toml, cargo);
  writeFileSync(lockfile, locked);

  return {
    syncVersions() {
      execFileSync(
        process.execPath,
        ['--experimental-strip-types', 'npm/version.ts'],
        { cwd, stdio: 'pipe' }
      );
    },
    read() {
      return [readFileSync(toml, 'utf8'), readFileSync(lockfile, 'utf8')];
    },
  };
}

test('updates only Tenet in both files and is idempotent', (context) => {
  const files = fixture(context, manifest, lock);
  const bumped = 'name = "tenet"\nversion = "0.1.0"\n';
  files.syncVersions();
  const updated = files.read();
  assert.deepEqual(updated, [
    manifest.replace(crate, bumped),
    lock.replace(crate, bumped),
  ]);

  files.syncVersions();
  assert.deepEqual(files.read(), updated);
});

for (const [problem, cargo, locked] of [
  ['missing crate', '[dependencies]\n', lock],
  ['duplicate crate', manifest + manifest, lock],
  ['missing lock entry', manifest, unrelatedEntry],
  ['duplicate lock entry', manifest, lock + entry],
  ['ambiguous name', manifest, entry + 'name = "other"\n'],
  ['missing version', manifest, lock.replace(crate, 'name = "tenet"\n')],
  ['duplicate version', manifest, entry + 'version = "0.0.2"\n'],
]) {
  test(`${problem} leaves both files untouched`, (context) => {
    const files = fixture(context, cargo, locked);
    assert.throws(files.syncVersions, /Expected one tenet/u);
    assert.deepEqual(files.read(), [cargo, locked]);
  });
}
