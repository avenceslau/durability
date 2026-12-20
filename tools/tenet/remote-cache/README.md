# Private Tenet result cache

Use this for expensive, repeated comparisons of **trusted, self-contained** Worker checkouts. It caches the full JSON report, including service bindings and forward call sites. It never substitutes a declaration snapshot or runs an installer. A different head requires fresh analysis.

## Compare

Use Node 22.18+ and this revision's default (bundled tsrs) Tenet build. The companion needs no npm dependencies. From a directory containing two Git checkouts called `base` and `head`:

```sh
export TENET_BIN=/absolute/path/to/tenet
export TENET_CACHE_URL=https://tenet-cache.example.org
export TENET_CACHE_REPO=example.org/team/project
# Inject TENET_CACHE_READ_TOKEN from your secret manager.
# Only protected, trusted publishing jobs also receive TENET_CACHE_WRITE_TOKEN.
node /path/to/tools/tenet/remote-cache/compare.ts base head --env production
```

This runs the equivalent of `tenet --base base --head head --format json --env production`. Options: `--env NAME`, `--packages A,B`, `--no-callsite-analysis` (same semantics as Tenet). Exits **0** compatible, **1** breaking, **2** incomplete. Unset the URL to force local analysis. Missing settings, misses, bad responses and network errors fall back locally. Use Tenet directly for human output, Git refs or external checkers.

Use the same relative directory names, repository identifier and binary across machines. The key covers exact arguments, platform, binary bytes (including checker), ordered Git trees and actual contents, including ignored declarations, installed dependencies, lockfiles, Wrangler, tsconfig and tenet.json. Hashing twice can cost more than a small analysis.

Only opt in for isolated, immutable inputs with **all** analysis dependencies inside the checkouts. The client bypasses dirty or non-root checkouts, symlinks (including linked dependency trees), ambient parent projects, suspicious external references and logging overrides. These guards are conservative, not a sandbox or proof of hermeticity. Don't give tokens to untrusted branches or run the companion from untrusted code.

## Operator configuration

Use one private KV namespace and two sibling Workers per trust boundary. Set `RESULTS` to that namespace in both Wrangler configs. Route one HTTPS origin (no trailing slash) as follows; keep workers.dev and preview URLs disabled.

| Worker   | Route                      | Secret binding `TOKEN`                     |
| -------- | -------------------------- | ------------------------------------------ |
| `reader` | `GET /v1/results/<sha256>` | read token                                 |
| `writer` | `PUT /v1/publish/<sha256>` | **different** write token, trusted CI only |

Generate two independent random 32-byte secrets encoded as lowercase hex. Use secret bindings, not files, command arguments or logs. Restrict the publish route to trusted infrastructure. Never cache HTTP responses or log headers/bodies at the edge. The repo identifier scopes keys, not permissions: readers can read the entire namespace. Writers are trusted to attest results.

Only a digest and encrypted report (AES-256-GCM bound to that key using the read secret) travel to the cache, not files or stderr. Reports can include paths, type details and identifiers. Limit: 256 KiB including encryption, 24-hour KV TTL. KV is eventually consistent; a fresh write may miss. Publication requires a consistent exit 0/1 report, unchanged inputs and no stderr, including checker fallback diagnostics.

For local Worker development run `npm ci --ignore-scripts` here. With the repository root lint dependencies and `../target/debug/tenet` built, run `npm run lint`, `npm run typecheck` and `npm test`. Tests use Miniflare, loopback HTTP and temporary Git copies of Tenet fixtures. No account is needed.
