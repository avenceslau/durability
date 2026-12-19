import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { checkBudget } from './budget/budget.ts';
import { run } from './lifecycle/lifecycle.ts';

const commandTimeoutMs = 180_000;

const denyGroupAndOtherAccess = 0o077;

process.umask(denyGroupAndOtherAccess);

const stop = new AbortController();

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => stop.abort());
}

async function main() {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;

  const validAccount = account && /^[a-f0-9]{32}$/.test(account);

  if (!validAccount || !token?.trim()) {
    console.error('Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.');
    process.exitCode = 1;

    return;
  }

  const [, , ...args] = process.argv;

  await run(
    args,
    account,
    '.runs',
    async () => {
      console.log('Checking spend requirements');

      const { limits } = await import('./budget/limits.ts');
      await checkBudget(limits, account, token);
    },
    async (action, stage, fixture) => {
      // Finish writing state before cleanup, even after terminal interrupts.
      const child = spawn(
        process.execPath,
        [
          'node_modules/alchemy/bin/cli.js',
          action,
          '--stage',
          stage,
          '--yes',
          '--no-input',
          '--env-file',
          '/dev/null',
        ],
        {
          detached: true,
          stdio: 'ignore',
          timeout: commandTimeoutMs,
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            CI: 'true',
            ALCHEMY_TELEMETRY_DISABLED: '1',
            CLOUDFLARE_ACCOUNT_ID: account,
            CLOUDFLARE_API_TOKEN: token,
            E2E_STAGE: stage,
            E2E_FIXTURE: fixture,
          },
        }
      );

      const [code] = await once(child, 'close');

      if (code !== 0) {
        console.error(`Alchemy ${action} failed or timed out.`);
        throw new Error('Alchemy failure');
      }
    },
    stop.signal
  );

  console.log('Done');
}

try {
  await main();
} catch {
  console.error(
    'E2E failed. Check arguments, setup and last phase. Retry recovery if destroy failed.'
  );
  process.exitCode = 1;
}
