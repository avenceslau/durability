---
title: Workspaces and flags
description: Select Worker packages and Wrangler environments, control call-site analysis and verify coverage.
---

Run from a workspace root to check calls between Workers. For example, suppose a package named `gateway` calls a service in a package named `catalog`:

```sh
npx tenet check origin/main --packages gateway,catalog --env staging
npx tenet --base ./previous --head ./current --packages gateway,catalog --format json
```

## Which Workers are checked?

Tenet reads `pnpm-workspace.yaml` or the npm/Yarn `workspaces` field in `package.json`. It applies workspace globs and exclusions to named packages. A Worker has a `wrangler.toml`, `wrangler.json`, `wrangler.jsonc` or `cloudflare.config.ts` in its package directory. Shared packages can supply imported types without becoming Workers.

Tenet lists static sites without a Worker script in `coverage.skipped_packages`. It recognizes Wrangler's `assets.directory` and the [Cloudflare Vite plugin](https://developers.cloudflare.com/workers/vite-plugin/reference/static-assets/) with an `index.html` or nonempty `public/` directory. Vite supplies the assets directory at build time, so a static site using `cloudflare()` doesn't need an `assets` field.

Tenet runs `cloudflare.config.ts` with Node.js and the `@cloudflare/config` package your project already installs, so only check projects you trust. It loads the production configuration without a mode. Tenet checks these Workers when you omit `--env` or use `--env production`. They don't match other environments.

If the Worker config omits the entry point, Tenet checks for a literal TypeScript path in the Cloudflare Vite plugin options before skipping the site:

- With `cloudflare.config.ts`, use `cloudflare({ config: { entrypoint: './worker.ts' } })`.
- With Wrangler, use `cloudflare({ config: { main: './worker.ts' } })`.

Use a direct plugin call in the default export or in `defineConfig({ plugins: [...] })`. Tenet checks that Worker for RPC changes even if it serves assets. It doesn't execute Vite config or rely on build output. For computed options or an entry point it can't resolve, set `entrypoint` in `cloudflare.config.ts` or `main` in Wrangler.

Use **package names**, not paths or Wrangler script names, in `--packages`. Tenet pairs Workers by name even if a directory moved. A base TypeScript Worker missing from head can stop the comparison. A new caller can have no RPC classes of its own.

The filter selects APIs for backward checks and head callers for forward checks. Tenet can still inspect base callers outside the selection and load the services selected callers use. Include both ends to check changes in both directions.

## Which binding is used?

A service binding's `service` references the target's **Wrangler name**. For example, in the gateway's `wrangler.toml`:

```toml
[[env.staging.services]]
binding = "CATALOG"
service = "catalog-worker-staging"
```

This connects `env.CATALOG` to a Worker named `catalog-worker` with a `staging` environment, unless that environment specifies a different name. Use `entrypoint` for a named service class. Durable Object bindings use `class_name` and, for another Worker, `script_name`.

Without `--env`, Tenet considers top-level and named environments. With `--env staging`, it uses that environment's bindings, not a fallback to top-level bindings. An explicitly selected Worker must define it in both versions. Without a package filter, Workers missing it on both sides are skipped; a one-sided match or no matching Workers fails the check.

## Control the scope

| Goal                                                               | `check` flag                 | `tenet.json` setting                 |
| ------------------------------------------------------------------ | ---------------------------- | ------------------------------------ |
| Select packages                                                    | `--packages gateway,catalog` | `"packages": ["gateway", "catalog"]` |
| Select an environment                                              | `--env staging`              | `"env": "staging"`                   |
| Report only backward changes with detected base calls              | `--callsites-only`           | `"callsitesOnly": true`              |
| Disable forward checks                                             | `--no-check-forwards`        | `"noCheckForwards": true`            |
| Skip caller scans and compare forward contracts even without calls | `--no-callsite-analysis`     | `"noCallsiteAnalysis": true`         |

For `--base` and `--head`, use the same flags **except** `--callsites-only` and `--no-check-forwards`: set those in the [head configuration](/tenet/type-checking/) instead. On `check`, append `=false` to either of those two flags to override a configured `true`.

`--callsites-only` requires a workspace and cannot be combined with `--no-callsite-analysis`. Leave filtering off when callers outside the workspace might depend on the API. See [caller detection](/tenet/caller-detection/) for what counts as evidence.

## Verify coverage in CI

Every explicitly selected package must appear in the results or Tenet exits 2. At least one class must be checked, or a head caller detected with forward checking enabled. In JSON, `coverage.forward` is `callsites`, `conservative` (contracts only) or `disabled`. Inspect `coverage.skipped_packages` for reasons discovered Workers were skipped.

An undiscovered Worker won't appear in the skipped list. For an unfiltered run, assert names and class counts rather than just counting packages. This example uses `jq` and allows a caller-only gateway:

```sh
npx tenet check origin/main --format json > report.json || exit $?
jq -e '
  INDEX(.packages[]; .package_name) as $workers
  | ($workers.gateway != null) and ($workers.catalog.classes_checked > 0)
' report.json || exit 2
```
