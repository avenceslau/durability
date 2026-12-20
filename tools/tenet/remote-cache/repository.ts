import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalRepository } from './protocol.ts';

function fromOrigin(head: string) {
  if (!existsSync(join(head, '.git'))) {
    return null;
  }

  let remote: string;

  try {
    remote = execFileSync(
      'git',
      ['config', '--local', '--null', '--get-all', 'remote.origin.url'],
      {
        cwd: head,
        env: { PATH: process.env.PATH },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
      }
    );
  } catch {
    return null;
  }

  // Check raw input before URL parsing can collapse traversal or decode aliases.
  const [origin, end, extra] = remote.split('\0');

  if (end !== '' || extra !== undefined || /[\s?#\\]/.test(origin)) {
    return null;
  }

  const match =
    /^https:\/\/(?:[^/@]+@)?([^/:@]+)(?::443)?\/(.+)$/i.exec(origin) ??
    /^ssh:\/\/(?:[^/@:]+@)?([^/:@]+)(?::22)?\/(.+)$/i.exec(origin) ??
    /^(?:[^/@:]+@)?([^/:@]+):(.+)$/.exec(origin);

  if (!match) {
    return null;
  }

  const path = match[2].replace(/\/$/, '').replace(/\.git$/, '');

  return canonicalRepository(`${match[1]}/${path}`);
}

export function repositoryName(head: string, env: NodeJS.ProcessEnv) {
  if (env.TENET_CACHE_REPO !== undefined) {
    return canonicalRepository(env.TENET_CACHE_REPO);
  }

  if (env.GITHUB_REPOSITORY !== undefined) {
    const server = env.GITHUB_SERVER_URL ?? 'https://github.com';
    const match = /^https:\/\/([^/:]+)(?::443)?\/?$/i.exec(server);

    if (!match) {
      return null;
    }

    return canonicalRepository(`${match[1]}/${env.GITHUB_REPOSITORY}`);
  }

  return fromOrigin(head);
}
