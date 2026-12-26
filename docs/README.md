# Durability docs Worker

The documentation site uses [Nimbus](https://nimbus-docs.com/) on Astro and deploys to **Cloudflare Workers Static Assets**, not Pages. It includes navigation, light/dark themes, mobile layouts, and a build-time Pagefind search index. A small Worker redirects `shirei.dev` to the canonical `durability.build` host and serves the site's `ASSETS` binding. No SSR adapter or database is required.

## Develop

Use Node.js **22.23.4 or newer** (required by Astro) and the repository's pnpm version. From the repository root:

```sh
pnpm install
pnpm --filter durability-docs dev
```

Astro prints the local development URL. Search is available in the production build, not the Astro dev server.

## Build and preview the Worker

```sh
pnpm --filter durability-docs build
pnpm --filter durability-docs preview
```

`preview` runs Wrangler against `dist/` using the same static-asset configuration as deployment. Rebuild after content changes when using this preview.

## Experimental Tenet playground

Build the [local Worker](../tools/tenet/worker/README.md#run) first (Node 24). From the repository root:

```sh
TENET_PLAYGROUND=1 pnpm --filter durability-docs build
pnpm --filter durability-docs exec node scripts/tenet/preview.mjs
```

Open <http://127.0.0.1:8793/tenet/playground/>. Paste one URL and choose **Analyze**:

- `https://github.com/example/workers` — unchanged RPC signatures.
- `https://github.com/example/workers/pull/1` — `Shop.lookup` now takes a number instead of a string via a shared type. Follow the finding to `src/index.ts#L4`.
- `https://github.com/example/workers/pull/2` — same finding, but coverage is incomplete because the Worker skips executable configuration.

The preview proxies `POST /github` to local workerd with precompiled Tenet Wasm. By default only GitHub responses are synthetic; the links name fictional commits. Append `--public-github` to the preview command for unauthenticated, read-only public GitHub access. No account or App installation is needed. Stop the preview and run `TENET_PLAYGROUND=1 pnpm --filter durability-docs test:browser` for offline Chromium checks against the experimental build.

A normal build omits the route. Rebuild without the flag to return to the standard site and browser suite. No Worker binding or deployment changes are needed for the demo.

## Social previews

The [card renderer](./src/pages/og/_card.ts) uses local fonts and transparent crops of the interactive blueprints. A normal build needs no browser. To refresh the artwork after changing a drawing, build the docs first, install Playwright Chromium as below, then run:

```sh
pnpm --filter durability-docs exec node scripts/blueprint-crops.ts
pnpm --filter durability-docs build
```

Review the generated cards in `docs/dist/og/` and include the updated crops from `docs/src/pages/og/_art/` with the drawing.

## Validate

```sh
pnpm --filter durability-docs typecheck
pnpm --filter durability-docs build
pnpm --filter durability-docs test
pnpm --filter durability-docs deploy:check
```

The tests check every built page and internal link, search assets, the separate primitive guides and their leading sections, and the per-primitive internals deep dives. To also exercise the code-linked walkthroughs and render every diagram in Chromium:

```sh
pnpm --filter durability-docs exec playwright install chromium
pnpm --filter durability-docs test:browser
```

The browser checks use the built site through Wrangler. They verify complete source against the repository, automatic scrolling/file switching, code/graph synchronization, full-screen close/focus behavior, client-side navigation, no-JavaScript fallback, themes, and mobile layout. `deploy:check` is a Wrangler dry run; it does not publish anything and requires no Cloudflare credentials. Repository-wide `pnpm build`, `pnpm typecheck`, and `pnpm test` also include the docs workspace through the local Vite+ task runner.

## Deploy

GitHub Actions deploys the site. Nothing needs to be run by hand.

- **Production.** The release workflow calls [`docs-deploy.yaml`](../.github/workflows/docs-deploy.yaml) after it publishes packages, so the site follows each release. For a docs-only fix, run the **Docs deploy** workflow by hand from `main`.
- **Previews.** A pull request from a branch of this repository that changes the site or the source it reads gets a preview at `pr-<number>-durability-docs.<subdomain>.workers.dev`, with the URL posted as a comment. The preview is deleted when the pull request closes.

Both serve the `durability-docs` Worker from [`wrangler.jsonc`](./wrangler.jsonc), which has four Custom Domains:

- `https://durability.build` is the canonical site for links, search and social previews.
- `https://durability.shirei.dev` still serves the documentation.
- `https://www.durability.build` and `https://shirei.dev` permanently redirect with HTTP `308`, preserving the path and query string.

`workers.dev` is disabled. The Worker must run before asset matching so those domains redirect even for paths that match existing assets.

### The Worker has no bindings

A Cloudflare token that can deploy a Worker can also attach any KV namespace, R2 bucket, or D1 database in the account to it, without permission on those resources. The workflows are arranged so that a pull request cannot use that:

- [`docs.yaml`](../.github/workflows/docs.yaml) builds a pull request with no secrets and uploads the static output.
- [`docs-preview.yaml`](../.github/workflows/docs-preview.yaml) holds the token and always runs as it is on `main`. It takes the Worker script and `wrangler.jsonc` from `main` and only the static files from the pull request, then deletes the preview and fails if it has any binding other than `ASSETS`.
- [`docs-deploy.yaml`](../.github/workflows/docs-deploy.yaml) uploads a version, checks its bindings the same way, and only then sends it traffic.
- `scripts/worker.test.ts` lists every key `wrangler.jsonc` may contain, so adding a binding, variable, or environment means changing that test in review.

Keep it that way: do not add bindings to this Worker, and do not make these workflows run code from a pull request with the token present.

### One-time setup

Create a Cloudflare API token with the Workers **Editor** role for the `durability-docs` Worker only. It needs no zone permission, because the Custom Domains are already attached and the workflows do not change them. Then create two GitHub environments restricted to the `main` branch, `docs-preview` and `docs-production`, and give each the secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

### Deploying by hand

```sh
pnpm --filter durability-docs exec wrangler login
pnpm --filter durability-docs deploy
```

This builds and runs `wrangler deploy`. It is the only path that changes the Custom Domains, which needs the Workers Routes permission on the zone.

The `durability.build` and `shirei.dev` zones must be active in the deploying Cloudflare account, with permission to manage Custom Domains. Remove or resolve any conflicting existing DNS records or Worker routes before deployment. Wrangler manages the Custom Domain DNS and certificates; no account ID or zone ID is committed. Astro's `site` URL is set to `https://durability.build` for canonical links and the sitemap. Keep it aligned with the Worker's redirect target and Wrangler domains if the hostname changes.

## Edit content

- Guides live in [`src/content/docs/`](./src/content/docs/).
- Every primitive has a separate authored guide in [`src/content/docs/primitives/`](./src/content/docs/primitives/) (leading with when to use it, an example, why it exists, and public API details) and a paired implementation deep dive with its interactive architecture walkthrough in [`src/content/docs/internals/`](./src/content/docs/internals/). Keep both aligned with API and source changes.
- Guides for RPC transforms, storage and migrations, and lint rules live in [`src/content/docs/transforms.md`](./src/content/docs/transforms.md), [`storage.md`](./src/content/docs/storage.md), and [`lint.md`](./src/content/docs/lint.md). The lint guide and rule reference are under **Static analysis → Oxlint**.
- **Static analysis → Tenet** covers RPC compatibility in [`src/content/docs/tenet/`](./src/content/docs/tenet/). Edit [`index.md`](./src/content/docs/tenet/index.md) for both the overview and the npm README. Keep it plain Markdown with standard frontmatter and root-relative site links.
- Integration guides for TanStack DB and the Vite plugin live in [`src/content/docs/integrations/`](./src/content/docs/integrations/); they link to the generated companion references for the full API.
- End-to-end guides live in [`src/content/docs/compositions/`](./src/content/docs/compositions/) with interactive code-linked walkthroughs authored as MDX.
- Navigation and metadata live in [`astro.config.ts`](./astro.config.ts). Nimbus's layouts and UI are source-owned under `src/layouts/` and `src/components/`; `nimbus.json` records their scaffold provenance.
- Theme tokens live in [`src/styles/globals.css`](./src/styles/globals.css); Durability overrides live in [`src/styles/custom.css`](./src/styles/custom.css).
- Companion package references for storage types, transforms, lint, and TanStack DB are generated from their package READMEs by [`scripts/sync-reference.ts`](./scripts/sync-reference.ts) before development, build, and typecheck. Edit those READMEs, not their four ignored generated Markdown files. Cross-cutting references such as retries and migrations are authored separately. There is no monolithic Durability API page.

After editing a package README, restart the dev server or rerun the build to refresh its reference page. The self-contained quickstart source lives in [`examples/getting-started/`](../examples/getting-started/) and is typechecked by the examples workspace.

## Author a code-linked architecture walkthrough

`ArchitectureWalkthrough` is a project-owned Nimbus/MDX component, not a Mermaid overlay or a live execution sandbox:

```mdx
<ArchitectureWalkthrough example="billing">
  <Render file="architecture-help" />
</ArchitectureWalkthrough>
```

The composition models are `billing`, `email`, `dashboard`, `concurrency`, and `event-stream`. Every primitive internals page under `src/content/docs/internals/` has a model named after its primitive, such as `operations` or `semaphore-queue`.

- The [Astro component](./src/components/architecture/ArchitectureWalkthrough.astro) shows a small diagram preview in the guide. Clicking it opens a full-screen native dialog with the diagram and **complete source files**, not snippets. Component selection switches files and scrolls to the relevant lines. ← / → keys and the on-screen arrows walk through the flow; Escape/close restores focus and the guide's scroll position. Keyboard shortcuts only apply in the open explorer and leave file selectors and text selection alone. The dialog header has the scenario menu, and each step's card says what is durable and what is only in memory; no-JavaScript readers get source links and an ordered text fallback. Its small client module synchronizes the views using Nimbus's `mount()` lifecycle; no React island or server is required.
- Each model has its own file in [`src/architecture/`](./src/architecture/). A model declares nodes, edges, source excerpts, and named scenarios. Every step names the affected nodes/edges, a source range, and durable versus in-memory state.
- Import the actual example using `?raw`. Use `sourceExcerpt()` and `sourceFocus()` from [`src/lib/architecture.ts`](./src/lib/architecture.ts) with unique text anchors. **Do not copy code or hardcode line numbers.** Anchors locate the corresponding repository lines; `sourceFiles()` deduplicates and renders each entire file. Missing/ambiguous anchors and invalid graph references fail the build.
- Add a model to `src/architecture/index.ts`, then use its key in MDX. Registering the component globally happens in `src/components.ts`. If generated Markdown behavior changes, increment its `markdown.componentMap` revision in `astro.config.ts`; the textual fallback is preserved in `index.md` and `llms-full.txt`.
- Describe failures as illustrative assumptions, not as code the component executes. Never imply that caller-side headers implement remote idempotency, that a best-effort hook is durable, or that an unimplemented reconciliation step exists.
- Add the composition to `tests/browser/architecture.spec.ts`. Every scenario is checked for source highlights, graph highlights, state notes, and control boundaries. Both the build and typecheck tasks in `vite.config.ts` track example sources, package READMEs and Durability source and test files outside the docs workspace.

Nimbus supplies the docs shell and authoring pipeline; the architecture component is owned here and can evolve independently of Nimbus releases.
