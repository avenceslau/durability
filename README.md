# Durability

Durable operation tooling for Cloudflare Workers and SQLite-backed Durable Objects.

## Documentation

The documentation site targets **[durability.build](https://durability.build)**, with **shirei.dev** redirecting there. It is a [deployable Cloudflare Worker](./docs), with a getting-started guide, a separate page and implementation walkthrough for every primitive, illustrated application compositions, and searchable API references.

```sh
pnpm install
pnpm --filter durability-docs dev
```

To build and deploy it, see [docs/README.md](./docs/README.md).

## Packages

| Package                                           | Description                                                                                                                                                                                                |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`durability`](./packages/durability)             | Composable `Durability` operations, `DurabilityAlarms`, `DurabilityFanout`, `DurabilityLog`, `DurabilityRouting`, and `DurabilitySocket` browser sync for application-owned SQLite-backed Durable Objects. |
| [`@durability/storage`](./packages/storage)       | Shared migration types for Durable Object storage.                                                                                                                                                         |
| [`@durability/transforms`](./packages/transforms) | Typed caller and callee transforms for Cloudflare RPC, including a Vite plugin.                                                                                                                            |
| [`@durability/lint`](./packages/lint)             | Oxlint rules for durability migrations and alarm delegation.                                                                                                                                               |

Each package has its own API documentation. Complete example Workers for every primitive live in [`examples/`](./examples); they are type-checked as part of the validation suite.

## Tools

[Tenet](https://durability.build/tenet/) checks TypeScript RPC signatures across two versions of a Worker. Use it before a rolling deployment to catch changes that can break callers still running the previous version.

## Development

This repository uses pnpm. Libraries require Node.js 22 or newer; building the docs site requires Node.js 22.23.4 or newer.

```sh
pnpm install
pnpm format:check
pnpm lint
pnpm build
pnpm typecheck
pnpm pack:check
```

Run individual test suites from the root, for example:

```sh
pnpm --filter durability test:unit
pnpm --filter @durability/transforms test
```

See [Contributing](./CONTRIBUTING.md) for all suite commands. CI checks only affected formal specification areas on pull requests and skips them on pushes to `main`.

The Worker integration tests run locally through `@cloudflare/vitest-pool-workers`; they do not require Cloudflare credentials.

## Releases

Package versions and release notes are managed with [Changesets](https://github.com/changesets/changesets). Add a changeset to every pull request that changes a published package:

```sh
pnpm changeset
```

GitHub Actions creates and updates a version pull request. After that pull request is merged, the release workflow publishes the new package versions from `main` through npm trusted publishing and records provenance for each release.

Publishing requires a trusted publisher for each npm package that is restricted to the `release.yaml` workflow and the `npm` GitHub environment.

## License

[ISC](./LICENSE)
