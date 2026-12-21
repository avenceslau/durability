# Contributing

## Setup

Use Node.js 22.23.4 or newer to include the docs site, and the pnpm version declared in `package.json`.

```sh
pnpm install
```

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

## Documentation

Run `pnpm --filter durability-docs dev` to edit the docs site. Guides live in `docs/src/content/docs/`. Each primitive has its own authored file under `primitives/`, and end-to-end designs with architecture/failure diagrams live under `compositions/`. Keep the primitive docs aligned with implementation changes. Only companion package references are generated from package READMEs. See [docs/README.md](./docs/README.md) for Worker preview, validation, and deployment commands.

## Conventions

Keep public option properties optional (`foo?: T`). Once a helper resolves user configuration at construction or entry, represent intentionally absent or disabled internal fields, callbacks, and helper arguments as explicit `T | null` instead of propagating `undefined` or reintroducing it through optional chaining at internal boundaries. Keep `undefined` where it carries a distinct meaning such as uninitialized runtime state, unknown cached values, missing `Map` entries, function return values, platform APIs, persisted formats, protocol payloads, or tri-state options.

## Pull requests

Keep changes scoped to one concern and include tests for behavior changes. Add a changeset when a published package changes:

```sh
pnpm changeset
```

A changeset is not required for documentation, tests, or repository-only tooling that does not affect a published package.
