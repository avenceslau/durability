import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { waitForCommand } from './command.ts';

const commandTimeoutMs = 180_000;
const shutdownGraceMs = 10_000;

async function startChild(context: TestContext, onTerm: 'exit 0' | '') {
  const child = spawn(
    'sh',
    ['-c', `trap '${onTerm}' TERM; echo ready; read input`],
    {
      env: { PATH: process.env.PATH },
    }
  );

  context.after(() => {
    child.kill('SIGKILL');
  });
  await once(child.stdout, 'data');
  context.mock.timers.enable({ apis: ['setTimeout'] });

  return child;
}

test(
  'timeout fails even if the child exits successfully on SIGTERM',
  { timeout: 3000 },
  async (context) => {
    const child = await startChild(context, 'exit 0');
    const result = waitForCommand(child);

    context.mock.timers.tick(commandTimeoutMs);
    await assert.rejects(result, /timed out/);
    assert.equal(child.exitCode, 0);
  }
);

test(
  'a child that ignores SIGTERM is killed after the grace period',
  { timeout: 3000 },
  async (context) => {
    const child = await startChild(context, '');
    const result = waitForCommand(child);

    context.mock.timers.tick(commandTimeoutMs);
    assert.equal(child.killed, true);
    assert.equal(child.signalCode, null);
    context.mock.timers.tick(shutdownGraceMs);

    await assert.rejects(result, /timed out/);
    assert.equal(child.signalCode, 'SIGKILL');
  }
);
