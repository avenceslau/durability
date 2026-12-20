# Private Tenet result cache

Reuse complete JSON comparisons of two **trusted, self-contained** Worker checkouts. Hits preserve binding and forward-call diagnostics. A new head gets fresh analysis, never a comparison against a lossy declaration snapshot.

## Compare

Use Node 22.18+ and this revision's bundled-tsrs Tenet build. The companion needs no npm dependencies. From a parent of two existing clean Git checkouts:

```sh
export TENET_BIN=/absolute/path/to/tenet
export TENET_CACHE_URL=https://tenet-cache.example.org
export TENET_CACHE_REPO=example.org/team/project
# Inject TENET_CACHE_CLIENT_ID, TENET_CACHE_CLIENT_SECRET and
# TENET_CACHE_ENCRYPTION_KEY from your secret manager.
node /path/to/tools/tenet/remote-cache/compare.ts base head --env production
```

Only protected publishing jobs should also set `TENET_CACHE_PUBLISH=1`. The flag requests publication on a miss, **not** permission to publish. The CLI sends Access service credentials as `CF-Access-Client-Id` and `CF-Access-Client-Secret` over HTTPS without following redirects. Use an origin without a trailing slash. Unset the URL to force local analysis.

Equivalent to `tenet --base base --head head --format json --env production`. Supports `--env NAME`, `--packages A,B` and `--no-callsite-analysis` with Tenet's usual semantics. Exits **0** compatible, **1** breaking, **2** incomplete. Missing settings, misses, malformed responses, Access and network failures fall back to local analysis. No installer is run.

Use the same relative directory names, repository identifier and executable across machines. The key covers the platform, binary bytes including the checker, exact options, ordered Git trees and actual contents, including ignored declarations, installed dependencies, lockfiles, Wrangler, tsconfig and tenet.json. Hashing twice may cost more than a small analysis.

Only opt in for isolated, immutable inputs with **all** dependencies inside the checkouts. Dirty or non-root checkouts, symlinks (including linked dependencies), ambient parent projects, suspicious external references and logging overrides bypass the cache. These guards are conservative, not a sandbox. Never give credentials or encryption keys to untrusted jobs.

## Private deployment contract

1. Use **one Worker** (`worker/index.ts`, `worker/wrangler.jsonc`) for both paths. Bind one private R2 bucket as `RESULTS`. Disable public bucket access, workers.dev and preview URLs. Set a unique `CACHE_NAMESPACE` (1–63 lowercase letters, digits or hyphens) for the deployment and trust boundary. Use separate buckets and namespaces for different trust domains. Repository IDs partition keys, not permissions.
2. Before routing traffic, protect both paths on the same HTTPS host with separate Cloudflare Access self-hosted applications. Use **Service Auth** policies restricted to the specified service tokens. No Bypass policies, unprotected aliases, fallback routes, or public HTTP caching. Do not log request headers or bodies.
3. In `worker/wrangler.jsonc`, set `ACCESS_ISSUER` to the pinned team origin `https://<team>.cloudflareaccess.com` and supply the **distinct** application audience tags below. The Worker rejects missing or identical audiences. It verifies the signed `Cf-Access-Jwt-Assertion` (team JWKS, RS256, issuer, route-specific audience and required expiry) before edge or R2 access. Client headers alone never authorize a request.

| Audience variable    | Protected path             | Service Auth principals         |
| -------------------- | -------------------------- | ------------------------------- |
| `ACCESS_READ_AUD`    | `GET /v1/results/<sha256>` | approved readers and trusted CI |
| `ACCESS_PUBLISH_AUD` | `PUT /v1/publish/<sha256>` | trusted CI only                 |

For example, route both `tenet-cache.example.org/v1/results/*` and `tenet-cache.example.org/v1/publish/*` to `tenet-cache`. CI uses the same service credentials for both paths; Access issues the assertion for the application covering each path.

Issue individual service credentials. Separately distribute **one shared random 32-byte lowercase hex encryption key** to authorized clients in the domain, not to the Worker. Service credentials rotate independently. For encryption key rotation or a trust change, revoke old access as appropriate, switch the Worker to a new namespace and distribute a new shared key. Do not reuse the previous namespace or assume global purges.

## Storage and expiry

Only a digest and an encrypted result (AES-256-GCM bound to that digest, 256 KiB maximum including overhead) go to storage. Trusted writers attest results; the CLI authenticates and validates reports before replay. No source files or stderr are uploaded. Publication requires unchanged inputs, a consistent exit 0/1 report and no stderr, including checker fallback diagnostics.

R2 keys are `<CACHE_NAMESPACE>/v1/<digest>`. Configure an R2 lifecycle rule **per prefix** (e.g. `example-team-epoch-1/v1/`): delete objects **7 days after upload**. Retain cleanup rules for retired prefixes. Reads enforce expiry at 604800 seconds from R2 upload regardless of deletion lag. Conditional PUT keeps the first result until expiry; duplicates do not extend it.

A named Workers Cache stores a separate encrypted response per location for at most five minutes or the remaining lifetime, whichever is shorter. Only positive hits populate it. Access is checked on every request. Outward responses are private, no-store. Cache API failures fall back to R2. Early object deletion does not evict already cached copies.

## Local validation

Run `npm ci --ignore-scripts` here. With repository root lint dependencies, OpenSSL and `../target/debug/tenet` available, run `npm run lint`, `npm run typecheck` and `npm test`. Tests use Miniflare, a local TLS gateway, temporary signing keys and Git copies of Tenet fixtures. No account is needed.

The single deployment conflicts with `durability/service-worker-layout`, which requires multiple sibling Workers. The rule remains enabled, so `npm run lint` reports that layout error.
