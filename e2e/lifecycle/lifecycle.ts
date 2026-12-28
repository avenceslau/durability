import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { fixtures } from '../fixtures.ts';

const stageBytes = 16;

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
  const [name, target, ...extra] = args;
  const recovery = name === 'destroy';

  if (
    extra.length ||
    (recovery && (!target || !/^e2e-[a-f0-9]{32}$/.test(target))) ||
    (!recovery && target !== undefined)
  ) {
    throw new Error('Invalid run arguments');
  }

  const stage = target ?? `e2e-${randomBytes(stageBytes).toString('hex')}`;
  const file = join(directory, stage);
  const reminder = `Recovery: pnpm e2e destroy ${stage}`;

  async function destroy(fixture: string) {
    console.log(`Destroying ${stage}`);
    await alchemy('destroy', stage, fixture);
    await unlink(file);
  }

  if (recovery) {
    const [owner, saved] = (await readFile(file, 'utf8')).split('\n');

    if (owner !== account) {
      throw new Error('Wrong cleanup account');
    }

    if (!saved || !fixtures.has(saved)) {
      throw new Error('Unknown fixture');
    }

    console.log(reminder);
    await destroy(saved);
    signal.throwIfAborted();

    return;
  }

  if (!name || !fixtures.has(name)) {
    throw new Error('Unknown fixture');
  }

  await preflight();
  signal.throwIfAborted();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(file, `${account}\n${name}`, {
    flag: 'wx',
    mode: 0o600,
  });

  console.log(reminder);

  try {
    signal.throwIfAborted();
    console.log(`Deploying and checking ${name}`);
    await alchemy('deploy', stage, name);
  } finally {
    await destroy(name);
  }

  signal.throwIfAborted();
}
