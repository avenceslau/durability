import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';

const commandTimeoutMs = 180_000;
const shutdownGraceMs = 10_000;

export async function waitForCommand(child: ChildProcess) {
  let forceStop: NodeJS.Timeout | undefined;

  const deadline = setTimeout(() => {
    forceStop = setTimeout(() => child.kill('SIGKILL'), shutdownGraceMs);
    child.kill('SIGTERM');
  }, commandTimeoutMs);

  try {
    const [code] = await once(child, 'close');

    if (forceStop) {
      throw new Error('Alchemy timed out');
    }

    if (code !== 0) {
      throw new Error('Alchemy failed');
    }
  } finally {
    clearTimeout(deadline);
    clearTimeout(forceStop);
  }
}
