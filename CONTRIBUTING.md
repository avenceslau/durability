# Contributing

## Setup

Use Node.js 22.23.4 or newer to include the docs site, and the pnpm version declared in `package.json`.

```sh
pnpm install
```

## Workspace tasks

Run `pnpm build`, `pnpm lint`, `pnpm typecheck` or `pnpm test` from the root. These use the local Vite+ runner and the existing package scripts. For a subset, put Vite+ filters **before** the task name. Arguments after the name go to the package script.

```sh
pnpm exec vp run --fail-if-no-match --filter='./packages/*' repo:build
pnpm exec vp run --fail-if-no-match --filter='!durability-docs' repo:test
```

Only build, lint and typecheck tasks are cached. Builds clear `dist` before compiling or restoring it. Tests run every time, after the builds they need. Use `pnpm exec vp run --last-details` to inspect hits and `pnpm exec vp cache clean` to clear the local cache under `node_modules/.vite/task-cache`. Don't enable script caching globally: release and deployment scripts must always execute.

Cached tasks don't see most environment variables. If a task reads one, list it under `cache.env` in its config so that a change reruns the task. The docs build also reruns when a `PUBLIC_*` variable changes.

Maintainers can also reuse results from an experimental remote cache by setting `VP_REMOTE_CACHE_URL`. Don't put the URL in a Vite config, or every `vp run` would read from it.

New workspaces should expose their `repo:*` tasks in `vite.config.ts`; see [the shared tasks](./tools/tasks.ts). Keep the runner pinned to a version compatible with the Workers pool's Vitest peers.

## Fast feedback while editing

Run a specific test file from the repository root. For example, when editing recurring alarms:

```sh
pnpm --filter durability test:unit src/alarms/every.test.ts
```

For an optional type check between edits, use [tsrs](https://github.com/oxc-project/tsrs) without changing the workspace dependencies. The first run downloads the compiler. Include the client config for browser-facing changes.

```sh
pnpm dlx --package=tsrs@7.1.0 tsrs --noEmit -p packages/durability/tsconfig.json
pnpm dlx --package=tsrs@7.1.0 tsrs --noEmit -p packages/durability/tsconfig.client.json
```

Run the normal checks below before submitting. tsrs can resolve different declarations than the pinned TypeScript compiler. Vitest's `--changed` can miss files read at runtime, such as `packages/lint/opinionated-cf.json`, and exit successfully without running any tests.

## Validation

Run checks individually from the repository root. Package validation reads the built packages.

```sh
pnpm format:check
pnpm lint
pnpm build
pnpm typecheck
pnpm pack:check
```

Each test suite has its own CI check. The required `Test` status summarizes their results without rerunning tests.

```sh
pnpm --filter durability test:unit
pnpm --filter durability test:workers
pnpm --filter durability test:machine
pnpm --filter @durability/lint test
pnpm --filter @durability/transforms test
pnpm --filter @durability/tanstack-db test
pnpm --filter durability-examples test
```

Both docs suites read the built site. If you haven't run the root build, build just the site first. Only the browser suite needs Chromium.

```sh
pnpm --filter durability-docs build
pnpm --filter durability-docs test
pnpm --filter durability-docs exec playwright install chromium
pnpm --filter durability-docs test:browser
```

## Formal specifications

Add bounded TLA-ts models under `packages/durability/specs/<area>/*.tla.ts`. Import production helpers with explicit `.ts` extensions. Export actions and at least one invariant or temporal property. Keep inputs finite and include boundary cases; see the [retry model](./packages/durability/specs/retries/exponential.tla.ts).

On pull requests, Format compares the PR head with its merge base with the target branch, including for stacked PRs. Renames count at both paths. Each affected area runs in a separate `Formal specifications` check. Pushes to `main` and PRs with no affected areas start no model checker.

The [selector](./packages/durability/specs/select.ts) starts from each area's models and `src/<area>/` implementation. It follows static TypeScript imports and re-exports, including type imports, `.js` references to `.ts` files and workspace sources. This includes shared dependencies such as the scheduler. For protocols that don't match the directory convention, update `implementations`: retries covers `src/utils.ts`, and operations also covers alarms and memoize. Computed imports and protocol relationships not expressed by imports need explicit ownership. Add selector regressions to `specs/select.test.ts` (part of the unit suite).

Changes to shared checking code, CI, compiler configuration or the lockfile conservatively select all areas. Adding an unrelated root script alone does not select models. Spec, build and install lifecycle scripts still trigger full coverage. For `packages/durability/package.json`, the selector ignores version bumps and checks only consumers of newly added exact export paths. Other manifest changes, including dependency changes, wildcard additions and edits to existing exports, select all areas. Missing implementations and unresolved local imports fail selection. Docs, examples, tests and unrelated packages don't select models on their own.

For explicit local investigation, run `pnpm spec retries` or pass several area names separated by spaces. `pnpm spec` with no arguments checks every area. Selected models are typechecked before verification. Each model has two minutes. Inspect the printed frame and counterexample on failure.

A model that passes can still differ from the code. `specs/*.conformance.test.ts` compares a model with recordings of the real code. See the [scheduler rollback test](./packages/durability/specs/rollback.conformance.test.ts) for an example.

## Documentation

Run `pnpm --filter durability-docs dev` to edit the docs site. Guides live in `docs/src/content/docs/`. Each primitive has its own authored file under `primitives/`, and end-to-end designs with architecture/failure diagrams live under `compositions/`. Keep the primitive docs aligned with implementation changes. Only companion package references are generated from package READMEs. See [docs/README.md](./docs/README.md) for Worker preview, validation, and deployment commands.

## Tenet development and releases

[Tenet](./tools/tenet) builds with Cargo. Use Rust 1.99+ and Cargo with access to the pinned tsrs Git revision. Keep the tsrs crates on the same revision. From the repository root:

```sh
cargo test --locked --manifest-path tools/tenet/Cargo.toml
cargo run --locked --manifest-path tools/tenet/Cargo.toml -- \
  --base tools/tenet/tests/fixtures/method_removed/base \
  --head tools/tenet/tests/fixtures/method_removed/head
```

The example exits 1 because the new version removes `MyDurableObject.handleMessage`. The [overview](./docs/src/content/docs/tenet/index.md) also supplies the npm README. Use plain Markdown and root-relative site links there.

### Reusing Rust builds

On Linux or macOS, install [sccache](https://github.com/mozilla/sccache/releases) 0.23+ with WebDAV support. From the repository root:

```sh
tools/tenet/cached-cargo test --locked

# Optional: use your personal cache, falling back to the default branch.
cachectl login
cachectl run tools/tenet/cached-cargo test --locked
```

The helper uses disk by default, falls back to Cargo without sccache, and runs in `tools/tenet` with CI's debug and static zlib settings and incremental compilation disabled. For Linux x64 CI parity, pass `+1.99.0` before `test`. Targets, compiler versions and flags affect reuse. Plain `cargo` still supports incremental builds.

If you have the optional `cachectl` client and an authorized login, it discovers the repository from its GitHub origin. To read only the public main cache instead, set `TENET_SCCACHE_URL` to `<trusted gateway origin>/github/1304226204/sccache`. Never use an untrusted cache: compiled artifacts are executable inputs.

The `BUILD_CACHE_URL` repository variable is the HTTPS gateway origin, not a project URL. CI adds GitHub's repository ID automatically. The server checks GitHub's signed identity and selects the namespace. Only the Tenet workflow on pushes to `main` writes the main cache, which never reads PR or developer results. Same-repository PRs write their own cache and fall back to main. Forks read only the public main cache. Release jobs never use the helper.

### Releasing Tenet

Use `pnpm changeset` and select `@durability/tenet`. The workspace [manifest](./tools/tenet/npm/package.json) is private so the regular publisher never ships an incomplete CLI. The **Version packages** PR updates that version, the changelog, `Cargo.toml` and `Cargo.lock` together. Don't bump Cargo separately.

Merging that PR into `main` triggers [Release Tenet](./.github/workflows/release-tenet.yaml) when Tenet's version changes. It builds five native binaries with bundled tsrs, vendored libgit2 and static zlib, then publishes one public npm package with provenance. A normal [Tenet PR](./.github/workflows/tenet.yaml) runs the version checks and Linux x64 tests only.

For a manual build, run **Release Tenet** with **publish** unchecked. Select **smoke** to test offline installation on all five targets. Smoke tests don't block publishing. If automatic publication failed before npm accepted the package, rerun the failed jobs or dispatch on `main` with **publish** checked.

To reproduce packaging with Node.js 24 and Cargo, extract the native artifacts into `tools/tenet/target/native/<platform>-<arch>/` and run these commands from `tools/tenet`:

```sh
node npm/stage.ts
npm pack ./target/npm --pack-destination target
```

Restrict the GitHub environment to `main`. The [npm trusted publisher](https://docs.npmjs.com/trusted-publishers/) must match `avenceslau/durability`, `release-tenet.yaml` and environment `npm`. Only the publish job needs OIDC. No stored npm token is required.

### Check the Intel Mac build locally

On Apple silicon with the Xcode Command Line Tools installed, run this from `tools/tenet` to build `darwin-x64` without publishing:

```sh
rustup toolchain install 1.99.0 --profile minimal --target x86_64-apple-darwin
CARGO_PROFILE_RELEASE_STRIP=symbols LIBZ_SYS_STATIC=1 VCPKGRS_DISABLE=1 \
  cargo +1.99.0 build --release --locked --bin tenet --target x86_64-apple-darwin
binary=target/x86_64-apple-darwin/release/tenet
lipo "$binary" -verify_arch x86_64
otool -L "$binary"
```

Expect only system libraries and frameworks (libiconv, libSystem, Security and CoreFoundation), not dynamic libgit2, OpenSSL, SSH or zlib. For local packaging, copy this binary to `target/native/darwin-x64/tenet`, not the host build from `target/release/tenet`. These checks don't replace the offline install smoke test on an Intel Mac.

## Pull requests

Keep changes scoped to one concern and include tests for behavior changes. Add a changeset when a published workspace package changes:

```sh
pnpm changeset
```

A changeset is not required for documentation, tests, or repository-only tooling that does not affect a published package.
