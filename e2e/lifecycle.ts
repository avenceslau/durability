import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { fixtures } from './fixtures.ts';

type Command = (
  action: 'deploy' | 'destroy',
  stage: string,
  fixture: string
) => Promise<void>;

export async function run(
  args: string[],
  account: string,
  directory: string,
  preflight: () => Promise<void>,
  alchemy: Command,
  signal: AbortSignal
) {
  const [name, target] = args;
  const cleanup = name === 'destroy';
  const stage = cleanup ? target : `e2e-${randomBytes(16).toString('hex')}`;

  if (
    !stage ||
    !/^e2e-[a-f0-9]{32}$/.test(stage) ||
    args.length !== (cleanup ? 2 : 1)
  ) {
    throw new Error('Invalid run arguments');
  }

  const file = join(directory, stage);
  let fixture = name;

  if (cleanup) {
    const [owner, saved] = (await readFile(file, 'utf8')).split('\n');

    if (owner !== account) {
      throw new Error('Wrong cleanup account');
    }

    fixture = saved;
  }

  if (!fixture || !fixtures.has(fixture)) {
    throw new Error('Unknown fixture');
  }

  if (!cleanup) {
    await preflight();
    signal.throwIfAborted();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(file, `${account}\n${fixture}`, {
      flag: 'wx',
      mode: 0o600,
    });
  }

  console.log(`Recovery: pnpm e2e destroy ${stage}`);

  try {
    if (!cleanup) {
      signal.throwIfAborted();
      console.log(`Deploying and checking ${fixture}`);
      await alchemy('deploy', stage, fixture);
    }
  } finally {
    console.log(`Destroying ${stage}`);
    await alchemy('destroy', stage, fixture);
    await unlink(file);
  }

  signal.throwIfAborted();
}
