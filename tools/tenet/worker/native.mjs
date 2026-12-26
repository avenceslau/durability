import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export function runNativeOracle(base, head) {
  const dir = mkdtempSync(join(tmpdir(), 'tenet-'));
  try {
    for (const [side, files] of Object.entries({ base, head })) {
      for (const [path, content] of files) {
        const file = join(dir, side, path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, content);
      }
    }

    const cli = spawnSync(
      '../target/debug/tenet',
      [
        '--base',
        join(dir, 'base'),
        '--head',
        join(dir, 'head'),
        '--format=json',
      ],
      { encoding: 'utf8' }
    );
    assert.ifError(cli.error);
    return cli;
  } finally {
    rmSync(dir, { recursive: true });
  }
}
