# Tenet in local workerd (experiment)

This runs a **backward RPC compatibility check on raw TypeScript**, not the CLI or a full TypeScript checker. The test starts Miniflare with a precompiled Rust `CompiledWasm` module. Only the test process runs native Tenet, on separate synthetic fixtures, to compare results. No account, deployment or remote checker is involved.

## Run

From the repository root with Node 24, pnpm, Rust 1.99+, the `wasm32-unknown-unknown` standard library and `cargo-gc` (`cargo install cargo-gc --locked`):

```sh
pnpm install --frozen-lockfile
cd tools/tenet
cargo gc build --locked
cargo gc test --locked
cd worker
cargo gc build --locked --release --target wasm32-unknown-unknown
cargo gc test --locked
pnpm typecheck
pnpm lint
pnpm test
```

With rustup, install the target with `rustup target add wasm32-unknown-unknown`. For a distribution without `rust-lld`, set `CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_LINKER=wasm-ld` before building. Run the Wasm build **inside this directory** for the 16 MiB linear memory ceiling in `.cargo/config.toml`. Use the default Cargo target directories. `pnpm test` runs the Worker, checks isolation and prints sizes and timings, then disposes of the local runtime and storage.

## Accepted input

`POST /compare` takes at most 16 KiB of UTF-8 JSON. For example, in the Miniflare test:

```js
const entry = `import { DurableObject } from 'cloudflare:workers';
import type { Value } from './types';
export class Counter extends DurableObject { put(value: Value): void {} }`;
const base = { 'index.ts': entry, 'types.ts': 'export type Value = string;' };
const head = { ...base, 'types.ts': 'export type Value = number;' };
const response = await worker.dispatchFetch('http://localhost/compare', {
  method: 'POST',
  body: JSON.stringify({ base, head }),
});
const report = await response.json();
// 200: report.breaking_changes[0].type === 'ParameterTypeChanged'
// report.summary.breaking_changes_count === 1
```

- Each revision contains exactly those two files. `types.ts` exports one non-generic alias for `string`, `number` or `boolean`. The experiment rejects the names `DurableObject`, `Promise`, `Array` and `ReadonlyArray`.
- `index.ts` has those two single-name imports in order, without renaming, then one named exported class directly extending `DurableObject`. The type import must match the export. No comments (including reference directives), configs, other declarations or paths.
- Only distinct, unmodified instance methods with identifier names, explicit `void` returns and empty bodies. Parameters are required identifiers annotated with the imported alias or a supported primitive. No generics, overloads, decorators or inference. Base must have a method; head may remove the last one.
- A successful comparison returns Tenet's `breaking_changes` and `summary` even when breaking. Only a **200 with no changes** is clean within this subset. Invalid, missing, unresolved or unsupported inputs return 422; oversized requests return 413. Do not treat failures as compatibility.

## Boundary and results

Building the parent library even with `--no-default-features --target wasm32-unknown-unknown` hits unsupported `mio` networking through Tokio. This separate crate compiles Tenet's declaration visitor, types, errors and differ directly. Neither native features nor release builds change. Git, workspace discovery, SQLite migration checks, LSP, threads, Node subprocesses and bundled tsrs stay out of Wasm.

Rust checks Oxc parse and syntax diagnostics and validates the AST before passing it to the same visitor as `load_snapshot_full_from_source`. No `.d.ts` generation or source execution. It resolves the one imported alias per revision, then runs `compare_classes` and `check_comparison_depth`. Hono creates a fresh instance per comparison: `input(n)` reserves bytes, `check()` returns the signed JSON length (negative on error), `output()` gives its address. No Rust filesystem imports.

The local tests match native `--format json` except for source locations on unchanged, additive, removed-method and incompatible-alias pairs. Malformed TypeScript fails both. Removing `head/types.ts` left native Tenet reporting zero changes in this fixture; the Worker rejects the incomplete pair.

### Filesystem trial

Prefer the bounded source maps above for one-shot checks: no storage writes, project identifiers or cleanup. For repeated reads the tests also use a fresh SQLite-backed `PROJECTS` Durable Object per project and revision pair, directly via the binding. `PUT /base/index.ts`, `/base/types.ts`, `/head/index.ts` and `/head/types.ts` accept raw UTF-8 once (204, overwrite 409). `GET /compare` reads all four into the same bounded input; missing files fail. These routes aren't exposed by the outer Worker.

The published `worker-fs-mount@0.3.0` aliases intercept **JS** `node:fs` and `node:fs/promises`, not `std::fs`. The test exercises sync reads/writes inside the owner using `withMounts` and `durable-object-fs@2.0.0`'s `LocalDOFilesystem(ctx.storage)` per request. An async-only RPC mount cannot supply synchronous access. Persistence adds upload requests, storage and serialization; no private memory filesystem is needed.

### Local measurements

One run (Rust 1.99.1, Miniflare 4.20260630.0): Wasm 841,817 bytes (299,035 gzip), bundled JS 46,863 bytes (16,906 gzip). The alias-change fixture used 1,245,184 bytes of Wasm linear memory after comparison, not total isolate memory. Thirty sequential warm `dispatchFetch` round trips including body consumption measured 2.01 ms median, 3.41 ms p95.

[Workers limits](https://developers.cloudflare.com/workers/platform/limits/) list 64 MiB uncompressed per Worker (no compressed cap), 128 MB per isolate and one second of startup. HTTP CPU budgets are 10 ms Free and 30 s by default on Paid (up to 5 min). Local wall time is **not** CPU time; production startup, peak memory and CPU fit remain unverified.

Next, separate Tenet's two-pass source visitor and registry from the native checker and module resolver. Resolve relative imports against a bounded revision map with explicit missing/ambiguous diagnostics before broadening signatures. Test workspace graphs, package resolution and caller coverage against native fixtures separately; a mounted directory alone doesn't provide those semantics.
