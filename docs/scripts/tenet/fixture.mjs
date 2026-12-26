import { base, fixture, head } from '../../../tools/tenet/github/fixture.mjs';

const breakingPullNumber = 1;
const incompletePullNumber = 2;

export function syntheticGitHub() {
  const files = {
    'wrangler.json': '{"name":"shop","main":"src/index.ts"}',
    'src/index.ts': `import { WorkerEntrypoint } from 'cloudflare:workers';
import type { Id } from './types';
export class Shop extends WorkerEntrypoint {
  lookup(id: Id): void {}
}`,
    'src/types.ts': 'export type Id = string;',
  };

  const github = fixture(files, files);
  const changed = { ...files, 'src/types.ts': 'export type Id = number;' };

  for (const [number, sha, sources] of [
    [breakingPullNumber, 'c'.repeat(head.length), changed],
    [
      incompletePullNumber,
      'd'.repeat(head.length),
      { ...changed, 'cloudflare.config.ts': 'throw Error()' },
    ],
  ]) {
    const fork = `contributor${number}/workers`;
    github.addTree(fork, sha, sources);
    github.addPull(number, {
      head: { sha, repo: { full_name: fork } },
      base: { sha: base },
    });
  }

  github.routes.set('example/initial/commits?per_page=1', [
    { sha: head, parents: [] },
  ]);
  github.addTree('example/initial', head, files);
  github.routes.set('example/empty/commits?per_page=1', [
    { sha: head, parents: [{ sha: base }] },
  ]);
  github.addTree('example/empty', head, {});
  github.addTree('example/empty', base, {});

  return (request) =>
    github.fetcher(request.url, {
      headers: Object.fromEntries(request.headers),
    });
}
