import { canonicalRepository } from '../protocol.ts';

export const lifetimeMs = 604800 * 1000;

export function objectKey(namespace: string, url: string) {
  // Hono's route params are decoded; only accept literal canonical paths.
  const path = url.split('?', 1)[0];

  const match =
    /^https?:\/\/[^/]+\/v1\/(?:results|publish)\/(.+)\/([a-f0-9]{64})$/.exec(
      path
    );

  if (!match || canonicalRepository(match[1]) !== match[1]) {
    return null;
  }

  const [, repository, digest] = match;

  return `${namespace}/v1/${repository}/${digest}`;
}
