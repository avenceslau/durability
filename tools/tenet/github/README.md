# Public GitHub input for Tenet

```ts
import { openGitHub } from './index.ts';

const source = await openGitHub({
  url: 'https://github.com/cloudflare/agents-starter',
});
const { head, base } = source;
for (const path of head.configs) {
  console.log(head.fileUrl(path, 1), await head.read(path));
}
console.log(base?.sha, head.sha, source.usage);
```

`openGitHub({ url, base?, head? }, fetch?)` accepts an HTTPS repository or `/pull/123` URL. The optional second argument is a trusted fetch implementation for local fixtures, **not** a URL or option from a user. Each revision has `repository` (`owner/name`), `sha`, `reason`, `url` (commit), `fileUrl(path, line?)`, `configs` (candidate paths), `skipped` (symlink/submodule paths), and this file provider:

```ts
type Source = {
  readonly paths: readonly string[];
  has(path: string): boolean;
  read(path: string): Promise<string>;
};
```

Use `has` for existence checks and `paths` for enumeration, then `read` exact repository-relative paths, including shared sources outside the Worker package. No changed-file filter. A required read failure rejects with `GitHubError` (`code`, `message`); stop or report incomplete. `base === null` means inventory only. Report `skipped` and any unsupported config, missing dependency or partial analysis as incomplete, never compatible. This module does not interpret repository code, resolve imports or issue a verdict.

## Revision selection

- Repository: the first result of [list commits](https://docs.github.com/rest/commits/commits#list-commits) on the default branch and its first parent, or `null` for a root commit.
- [Pull request](https://docs.github.com/rest/pulls/pulls#get-a-pull-request): head in its source repository, including forks, and the [merge base](https://docs.github.com/rest/commits/commits#compare-two-commits) of the pinned target and head. If the fork was deleted, try the head SHA in the target repository and reject symbolic head overrides. Never substitute the merge commit or target tip.
- `head` selects another ref in the head repository before calculating the default base. `base` directly selects a ref in the target repository instead of that calculation. Both accept ordinary ASCII branch names, tags and SHAs, e.g. `{ url, base: 'v1', head: 'release/next' }`.

All requests are unauthenticated GETs with no redirects. `api.github.com` resolves both commit IDs and lists their [recursive trees](https://docs.github.com/rest/git/trees#get-a-tree) on every call. `configs` mirrors Tenet's `find_wrangler_configs`: sorted Wrangler TOML/JSON/JSONC and `cloudflare.config.ts` paths outside hidden directories and `node_modules`. These are candidates, not confirmed Workers. Package manifests, Vite configs and other files remain available by path.

File reads use `https://raw.githubusercontent.com/owner/repo/<commit SHA>/<encoded path>`, not the REST API. Identical Git blob IDs share one read across revisions, renames and forks. The adapter verifies the UTF-8 content against the tree's size and Git blob SHA before reuse. A warm isolate retains at most 64 verified blobs of up to 128 KiB each, evicting the oldest first. Cache hits still require the path and matching metadata in the pinned tree.

Limits across both revisions: 48 requests, one in flight, 10 seconds per request, 12 MiB of response bodies, 5 MiB per metadata response, 16,000 entries per tree, 1,024 UTF-16 code units per path and 512 KiB per requested UTF-8 blob. Cross-call cache hits count against both budgets, but `source.usage` reports only actual network requests and response bytes. Inspect it **after** reads. Truncated trees, size mismatches, private/missing resources, rate limits and missing history reject rather than return partial input.

## Checks

From the repository root with Node 24 (the tests require neither Wasm nor GitHub access):

```sh
node --test tools/tenet/github/index.test.mjs
pnpm install --frozen-lockfile
pnpm exec oxfmt --check tools/tenet/github
pnpm exec oxlint tools/tenet/github
pnpm --filter durability exec tsc --ignoreConfig --strict --skipLibCheck --noEmit --target es2022 --types @cloudflare/workers-types --lib es2022 --module preserve --allowImportingTsExtensions ../../tools/tenet/github/index.ts
```

For local integration tests, `fixture(headFiles, baseFiles?)` in `fixture.mjs` accepts path-to-text objects. Pass the exported `url` and the fixture's `fetcher` to `openGitHub`; `requests` records the reads. Only the following smoke commands need network access. They count candidate configs, files and package manifests and sample one config and a nearby TypeScript file per revision, not RPC coverage.

```sh
node tools/tenet/github/smoke.mjs https://github.com/cloudflare/agents-starter
node tools/tenet/github/smoke.mjs https://github.com/cloudflare/templates
```
