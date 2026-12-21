# Private Tenet result cache

Reuse complete JSON comparisons of two **trusted, self-contained** Worker checkouts. Hits preserve binding and forward-call diagnostics. A new head gets fresh analysis, never a comparison against a lossy declaration snapshot.

## Compare

Use Node 22.18+ and this revision's bundled-tsrs Tenet build. The companion needs no npm dependencies. From a parent of two existing clean Git checkouts:

```sh
export TENET_BIN=/absolute/path/to/tenet
export TENET_CACHE_URL=https://tenet-cache.example.org
# Optional override, otherwise discovered from Actions or head's origin:
export TENET_CACHE_REPO=github.com/acme/payments
# Inject TENET_CACHE_CLIENT_ID, TENET_CACHE_CLIENT_SECRET and
# TENET_CACHE_ENCRYPTION_KEY from your secret manager.
node /path/to/tools/tenet/remote-cache/compare.ts base head --env production
```

Only protected publishing jobs should also set `TENET_CACHE_PUBLISH=1`. The flag requests publication on a miss, **not** permission to publish. The CLI sends Access service credentials as `CF-Access-Client-Id` and `CF-Access-Client-Secret` over HTTPS without following redirects. Use an origin without a trailing slash. Unset the URL to force local analysis.

Equivalent to `tenet --base base --head head --format json --env production`. Supports `--env NAME`, `--packages A,B` and `--no-callsite-analysis` with Tenet's usual semantics. Exits **0** compatible, **1** breaking, **2** incomplete. Missing settings, misses, malformed responses, Access and network failures fall back to local analysis. No installer is run.

Use the same relative directory names, repository identifier and executable across machines. The key covers the platform, binary bytes including the checker, exact options, ordered Git trees and actual contents, including ignored declarations, installed dependencies, lockfiles, Wrangler, tsconfig and tenet.json. Hashing twice may cost more than a small analysis.

Only opt in for isolated, immutable inputs with **all** dependencies inside the checkouts. Dirty or non-root checkouts, symlinks (including linked dependencies), ambient parent projects, suspicious external references and logging overrides bypass the cache. These guards are conservative, not a sandbox. Never give credentials or encryption keys to untrusted jobs.

### Preparing a pnpm workspace

Even an internal pnpm `workspace:*` symlink prevents caching. With caching configured and otherwise eligible inputs, both the first and repeat runs print `Tenet cache bypassed: checkout contains a symlink. Running locally.` on stderr and make no cache requests. Tenet still returns its usual JSON and exit code.

In the bundled pnpm fixture, both Workers depend only on `@myorg/shared`, which has no dependencies of its own. From `tools/tenet/remote-cache`, prepare isolated Git roots with a copy of each revision's shared package instead of a link:

```sh
fixtures="$PWD/../tests/fixtures/monorepo_basic"
cd "$(mktemp -d)" || exit 1
for tree in base head; do
  cp -R "$fixtures/$tree" "$tree"
  git -C "$tree" init -q
  git -C "$tree" add .
  git -C "$tree" -c user.name=Test -c user.email=test@example.org commit -qm fixture
  printf '\nnode_modules/\n' >> "$tree/.git/info/exclude"
  for worker in api-worker backend-worker; do
    scope="$tree/packages/$worker/node_modules/@myorg"
    mkdir -p "$scope"
    cp -R "$tree/packages/shared" "$scope/shared"
  done
done
```

Compare `base head` from that directory without `--env`, using an explicit test repository identifier. The cache test verifies identical diagnostics with links and copies, then a miss, publication and repeat hit with copies.

For other projects, include the full dependency tree and generated declarations for each revision. Don't copy through arbitrary links or omit dependencies to force a hit. If you can't prepare equivalent isolated inputs, run locally.

## Repository identity

A single deployment serves all repositories in the same team. No repository registration is needed. The CLI uses the **first configured** source:

1. `TENET_CACHE_REPO` as `host/owner/project` (not a URL).
2. `GITHUB_REPOSITORY=owner/project` with the host from `GITHUB_SERVER_URL` (default `https://github.com`). For example, `https://git.example.org` and `acme/payments` produce `git.example.org/acme/payments`.
3. The single local `remote.origin.url` of the **head checkout**, not the base or the directory running the CLI. This is a local Git config read, not network discovery.

`https://github.com/acme/payments.git`, `ssh://git@github.com/acme/payments.git` and `git@github.com:acme/payments.git` map to `github.com/acme/payments`. Only the dotted DNS host is lowercased. Keep owner and project case consistent: case-sensitive forges must not collide. Origin user info and the transport suffix are stripped. The readable repository name appears in request paths and storage keys; origin credentials, full Git URLs and local checkout paths do not.

Both client and Worker require two literal ASCII path segments after the host. Each is 1–128 characters, starts with a letter, digit or underscore, and may also contain dots and hyphens. No trailing or consecutive dots, encoded paths or final `.git` suffix. Missing or invalid identities cause local analysis, **not** fallback to another configured source. For local remotes, aliases, non-default ports or nested groups, use an explicit unique canonical override or leave caching off.

## Private deployment contract

1. Use **one Worker** (`worker/index.ts`, `worker/wrangler.jsonc`) for both paths. Bind one private R2 bucket as `RESULTS`. Disable public bucket access, workers.dev and preview URLs. Set a unique `CACHE_NAMESPACE` (1–63 lowercase letters, digits or hyphens) for the deployment and trust boundary. This namespace is a server-side setting, not a CLI argument or HTTP header.
2. Before routing traffic, protect both paths on the same HTTPS host with separate Cloudflare Access self-hosted applications. Use **Service Auth** policies restricted to the specified service tokens. No Bypass policies, unprotected aliases, fallback routes, or public HTTP caching. Do not log request headers or bodies.
3. In `worker/wrangler.jsonc`, set `ACCESS_ISSUER` to the pinned team origin `https://<team>.cloudflareaccess.com` and supply the **distinct** application audience tags below. The Worker rejects missing or identical audiences. It verifies the signed `Cf-Access-Jwt-Assertion` (team JWKS, RS256, issuer, route-specific audience and required expiry) before edge or R2 access. Client headers alone never authorize a request.

| Audience variable    | Protected path                                      | Service Auth principals         |
| -------------------- | --------------------------------------------------- | ------------------------------- |
| `ACCESS_READ_AUD`    | `GET /v1/results/<host>/<owner>/<project>/<sha256>` | approved readers and trusted CI |
| `ACCESS_PUBLISH_AUD` | `PUT /v1/publish/<host>/<owner>/<project>/<sha256>` | trusted CI only                 |

For example, route both `tenet-cache.example.org/v1/results/*` and `tenet-cache.example.org/v1/publish/*` to `tenet-cache`. CI uses the same service credentials for both paths; Access issues the assertion for the application covering each path.

**Team scope comes from Access.** The pinned issuer and paired application audiences map to one server-configured `CACHE_NAMESPACE` for both verified routes. Access does not provide a universal per-user team claim. Users authorized by the shared applications share that scope; repo names partition keys, not permissions. Neither Git owner nor email selects a team. Isolated teams require separate trusted mappings, namespaces and keys, never a client choice.

Issue individual service credentials. Separately distribute **one shared random 32-byte lowercase hex encryption key** to authorized clients in the domain, not to the Worker. Service credentials rotate independently. For encryption key rotation or a trust change, revoke old access as appropriate, switch the Worker to a new namespace and distribute a new shared key. Do not reuse the previous namespace or assume global purges.

## Storage and expiry

Only a canonical repository name, a digest and an encrypted result (AES-256-GCM bound to that digest, 256 KiB maximum including overhead) go to storage. Trusted writers attest results; the CLI authenticates and validates reports before replay. No source files or stderr are uploaded. Publication requires unchanged inputs, a consistent exit 0/1 report and no stderr, including checker fallback diagnostics. Workspace reports must show forward coverage (`callsites` or `conservative`) and no skipped packages. An exit 0 with skipped Workers is returned locally but is neither published nor replayed.

Even with confirmed findings, `coverage.incomplete: true` or a nonempty `coverage.unresolved_callers` array prevents both publication and replay. Complete reports may omit these fields; if present, they must be `false` and `[]`, respectively.

The canonical repository is included in the comparison digest **and** in both R2 and internal edge keys: `<CACHE_NAMESPACE>/v1/<host>/<owner>/<project>/<digest>`. For example, `GET /v1/results/github.com/acme/payments/<digest>` looks up `example-team-epoch-1/v1/github.com/acme/payments/<digest>`. The old digest-only routes return 404 for authorized requests. Old entries are never consulted or migrated; they age out. Update clients and Worker together; mismatched versions fall back to local analysis.

Configure an R2 lifecycle rule **per prefix** (e.g. `example-team-epoch-1/v1/`): delete objects **7 days after upload**. Retain cleanup rules for retired prefixes. Reads enforce expiry at 604800 seconds from R2 upload regardless of deletion lag. Conditional PUT keeps the first result until expiry; duplicates do not extend it.

A named Workers Cache stores a separate encrypted response per location for at most five minutes or the remaining lifetime, whichever is shorter. Only positive hits populate it. Access is checked on every request. Outward responses are private, no-store. Cache API failures fall back to R2. Early object deletion does not evict already cached copies.

## Local validation

Run `npm ci --ignore-scripts` here. With repository root lint dependencies, OpenSSL and `../target/debug/tenet` available, run `npm run lint`, `npm run typecheck` and `npm test`. Tests use Miniflare, a local TLS gateway, temporary signing keys and Git copies of Tenet fixtures. No account is needed.

Both routes intentionally share one Worker and R2 binding. The local lint config therefore exempts only `worker/index.ts` from `durability/service-worker-layout`, which requires sibling Workers. All 22 other Durability rules remain errors there. The layout rule still applies everywhere else, and the inherited anti-slop rules are unchanged.
