#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const launchErrorExitCode = 2;
const target = `${process.platform}-${process.arch}`;
if (process.platform === 'linux') {
  // SAFETY: Node reports always include a header, but only glibc builds report its version.
  const { header } = process.report.getReport() as {
    header: { glibcVersionRuntime?: string };
  };
  if (!header.glibcVersionRuntime) {
    console.error('tenet: Linux requires glibc. Alpine/musl is not supported.');
    process.exit(launchErrorExitCode);
  }
}

const executable = process.platform === 'win32' ? 'tenet.exe' : 'tenet';
const binary = join(import.meta.dirname, 'bin', target, executable);
const [, , ...args] = process.argv;
const { error, status, signal } = spawnSync(binary, args, {
  stdio: 'inherit',
});

if (error) {
  console.error(`tenet: cannot start ${target}: ${error.message}`);
  console.error(
    'Supported: macOS and glibc Linux (arm64/x64), Windows (x64). ' +
      'On a supported system, check permissions or reinstall @durability/tenet.'
  );
  process.exit(launchErrorExitCode);
}

if (signal) {
  process.kill(process.pid, signal);
}
process.exitCode = status ?? launchErrorExitCode;
