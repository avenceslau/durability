import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { models } from './select.ts';

const areas = models();
const [, , ...requested] = process.argv;
const selected = requested.length ? new Set(requested) : areas.keys();

const specs = [...selected].flatMap((area) => {
  const files = areas.get(area);

  if (!files) {
    throw new Error(`Unknown specification area: ${area}`);
  }

  return files;
});

const config = ts.getParsedCommandLineOfConfigFile(
  'packages/durability/specs/tsconfig.json',
  {},
  {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) {
      throw new Error(
        ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')
      );
    },
  }
);

if (!config) {
  throw new Error('Cannot read specification tsconfig');
}

const program = ts.createProgram(
  [import.meta.filename, ...specs],
  config.options
);

const diagnostics = [...config.errors, ...ts.getPreEmitDiagnostics(program)];

if (diagnostics.length) {
  const host = ts.createCompilerHost(config.options);
  throw new Error(ts.formatDiagnostics(diagnostics, host));
}

const cli = fileURLToPath(
  new URL('dist/cli.js', import.meta.resolve('tla/package.json'))
);

const timeoutMs = 120_000;

function check(spec: string) {
  console.log(`Checking ${spec}`);

  const checker = spawnSync(process.execPath, [cli, spec, '-frame', '-noTE'], {
    encoding: 'utf8',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'inherit'],
  });

  process.stdout.write(checker.stdout ?? '');

  if (checker.error) {
    throw checker.error;
  }

  if (checker.status !== 0) {
    throw new Error(
      `${spec}: checker failed (${checker.signal ?? checker.status})`
    );
  }

  // TLA-ts also accepts ordinary scripts, including empty files, as successful runs.
  if (!/^(INVARIANTS|PROPERTIES)\r?\n +\S/m.test(checker.stdout)) {
    throw new Error(
      `${spec}: no invariant or temporal property found in the frame`
    );
  }

  if (
    !checker.stdout.includes(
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
