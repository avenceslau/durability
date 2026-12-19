import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const pattern = 'packages/durability/specs/*/*.tla.ts';
const specs = globSync(pattern).sort();

if (specs.length === 0) {
  throw new Error(`No formal specifications found matching ${pattern}`);
}

const cli = fileURLToPath(
  new URL('dist/cli.js', import.meta.resolve('tla/package.json'))
);

const timeoutMs = 120_000;

function check(spec: string) {
  console.log(`Checking ${spec}`);

  const result = spawnSync(process.execPath, [cli, spec, '-frame', '-noTE'], {
    encoding: 'utf8',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'inherit'],
  });

  process.stdout.write(result.stdout ?? '');

  if (result.error) {
    throw result.error;
  }

  if (result.status !== 0) {
    throw new Error(
      `${spec}: checker failed (${result.signal ?? result.status})`
    );
  }

  // TLA-ts also accepts ordinary scripts, including empty files, as successful runs.
  if (!/^(INVARIANTS|PROPERTIES)\r?\n +\S/m.test(result.stdout)) {
    throw new Error(
      `${spec}: no invariant or temporal property found in the frame`
    );
  }

  if (
    !result.stdout.includes(
      'Model checking completed. No error has been found.'
    )
  ) {
    throw new Error(`${spec}: model checking did not finish`);
  }
}

for (const spec of specs) {
  try {
    check(spec);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
