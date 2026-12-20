import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { identity } from './identity.ts';
import { maxBytes } from './protocol.ts';
import { configuration, lookup, publish } from './remote.ts';

function argumentsForTenet() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      env: { type: 'string' },
      packages: { type: 'string' },
      'no-callsite-analysis': { type: 'boolean' },
    },
  });

  if (positionals.length !== 2) {
    throw new Error('Expected base and head');
  }

  const [base, head] = positionals;
  const options = ['--format', 'json'];

  if (values.env !== undefined) {
    options.push('--env', values.env);
  }

  if (values.packages !== undefined) {
    options.push('--packages', values.packages);
  }

  if (values['no-callsite-analysis']) {
    options.push('--no-callsite-analysis');
  }

  return {
    base,
    head,
    options,
  };
}

async function compare() {
  const input = argumentsForTenet();
  const binary = process.env.TENET_BIN ?? 'tenet';
  const config = configuration(input.head);

  delete process.env.TENET_CACHE_REPO;
  delete process.env.TENET_CACHE_CLIENT_ID;
  delete process.env.TENET_CACHE_CLIENT_SECRET;
  delete process.env.TENET_CACHE_ENCRYPTION_KEY;

  const key = config && identity(binary, input, config.repository);

  const cached = config && key ? await lookup(config, key) : null;

  if (
    config &&
    cached &&
    cached !== 'miss' &&
    identity(binary, input, config.repository) === key
  ) {
    process.stdout.write(cached.output);

    return cached.code;
  }

  const env = { ...process.env };
  const publishMiss = cached === 'miss' && config?.publish;

  if (publishMiss) {
    env.RUST_LOG = 'error,tenet_cache=debug,tenet::config=warn';
  }

  const args = ['--base', input.base, '--head', input.head, ...input.options];
  const child = spawn(binary, args, { env });
  const chunks: Buffer[] = [];
  let length = 0;
  let hasDiagnostics = false;

  child.stdout.on('data', (chunk: Buffer) => {
    process.stdout.write(chunk);
    length += chunk.length;

    if (length <= maxBytes) {
      chunks.push(chunk);
    }
  });
  child.stderr.on('data', (chunk: Buffer) => {
    hasDiagnostics = true;
    process.stderr.write(chunk);
  });

  const code = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (exit) => resolve(exit === 0 || exit === 1 ? exit : 2));
  });

  if (
    publishMiss &&
    key &&
    (code === 0 || code === 1) &&
    !hasDiagnostics &&
    length <= maxBytes &&
    identity(binary, input, config.repository) === key
  ) {
    await publish(config, key, Buffer.concat(chunks), code);
  }

  return code;
}

try {
  process.exitCode = await compare();
} catch {
  process.stderr.write(
    'Cannot run Tenet. Usage: node compare.ts BASE HEAD [--env NAME] [--packages LIST] [--no-callsite-analysis]\n'
  );
  process.exitCode = 2;
}
