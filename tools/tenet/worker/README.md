# Tenet in local workerd

Check **backward compatibility of explicit RPC signatures** in two in-memory TypeScript revisions. The Hono Worker runs the portable Rust parser, declaration visitor, registry and differ. It does not execute submitted code, generate declarations, invoke native Tenet or run a TypeScript checker. The Node test alone runs the CLI on synthetic fixtures as an independent comparison.

## Run

From the repository root with Node 24, pnpm, Rust 1.99+, the `wasm32-unknown-unknown` standard library and `cargo-gc` (`cargo install cargo-gc --locked`):

```sh
pnpm install --frozen-lockfile
cd tools/tenet
cargo gc build --locked
cargo gc test --workspace --locked
cd worker
cargo gc build --locked --release --target wasm32-unknown-unknown
cargo gc test --locked
pnpm typecheck
pnpm lint
pnpm test
node benchmark.mjs
```

With rustup, install the target with `rustup target add wasm32-unknown-unknown`. For a distribution without `rust-lld`, set `CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_LINKER=wasm-ld` before building. Run the Wasm build **inside this directory** for the 16 MiB linear memory ceiling in `.cargo/config.toml`. Use the default Cargo target directories. Miniflare loads the precompiled module as `CompiledWasm` and disposes of local storage after testing. No deployment or account required.

## Public GitHub URL

After the build above, from `tools/tenet/worker`:

```sh
node src/github/cli.mjs https://github.com/cloudflare/workers-chat-demo
```

This sends `POST /github` with `{"url":"https://github.com/cloudflare/workers-chat-demo"}` to local workerd. Only the URL is required. `node src/github/cli.mjs https://github.com/owner/repo v1 release/next` supplies optional `base` and `head` refs. The [GitHub adapter](../github/README.md) pins default HEAD and its first parent, or the PR head and merge base for `/pull/123` URLs. No credentials, uploaded sources or config parameters. The runner prints JSON to stdout and wall time to stderr. Exit codes: 0 for `no_breaking_changes`, 1 for `breaking`, 2 for incomplete or inventory-only reports.

For a reproducible **breaking** example without network access, run:

```sh
node --test --test-name-pattern='changed shared alias' src/github/index.test.mjs
```

The only input is `{"url":"https://github.com/example/workers"}`. Miniflare supplies synthetic GitHub responses; workerd runs the real discovery and differ. Changing only `packages/shared/value.ts` from `string` to `number` produces `ParameterTypeChanged` for `Api.put(value)` at `workers/api/src/index.ts:4:7`. Both Workers and both methods are checked. The test compares the result to the native CLI, including reason and position.

### Consumer contract

- **200** is a report, not a verdict. Read `status`: `breaking`, `no_breaking_changes`, `incomplete`, `no_workers`, or `no_baseline` (inventory only, `base: null`). An incomplete report can still contain breaking findings. Only `no_breaking_changes` is negative evidence, and only within `scope: 'explicit-rpc-signatures'`. Show `excluded` even then.
- `base` and `head` carry `repository`, `sha`, commit `url`, `reason`, candidate `configs`, `workers`, `partial`, `gaps`, `workersDiscovered`, `workersAnalyzed`, `methodsDiscovered` and `methodsAnalyzed`. Each Worker lists its `config`, nearest `packageRoot` (config directory if no manifest), optional `name` and `entrypoint`, `services`, Durable Object `objects`, `discovered` declarations, `analyzed` classes and `gaps`. Counts are per Worker. Discovery is a lower bound when reads or parsing fail. Analyzed means the pair passed the portable check, not that every binding or caller was verified.
- Render **both** revision and Worker gaps. `findings` retains the Tenet change fields below, plus `config` and `url` pinned to the head line (base for class removal). Treat repository strings as untrusted text. `usage` counts GitHub requests and response body bytes, not JS/Wasm memory.
- **400** invalid request, **413** over 4 KiB, **422** GitHub input unavailable, **500** unexpected failure: `{status:'incomplete', error, code?}`. Never infer compatibility from an error, a missing baseline or an empty array.

Static Wrangler TOML/JSON/JSONC selects each `main` independently on both sides. Match by config path, not class name across Workers. For lazy reads the Wasm `inspect` operation takes `[path, source]`, parses static module requests and returns class declarations and `Revision::import_candidates` for each import. Check every candidate against the immutable tree before fetching the unique match, including shared files outside the package. The resulting graph goes through the same `/compare` implementation; inspection alone never produces a verdict. URL checks store no repository data and do not use the project DO.

At most 12 configs per revision, 128 KiB per config, 256 dependencies per module, 128 KiB per encoded Worker pair, plus the [adapter limits](../github/README.md). Skipped links/submodules, executable or environment-specific configuration, unresolved bindings, imports or signatures, added/removed Workers and exceeded limits leave gaps. No dependency installs, config evaluation, path mappings, inference, caller or forward checks. The separate tsrs experiment only supports named fixtures and cannot provide trusted SDK types and source locations here.

## Optional GitHub App dry run

Pasting a public URL needs **no App**. After the Wasm build, run `node --test app.test.mjs` here. Only this test bundles `src/app/index.ts`: a separate Hono entrypoint in local workerd with a random test key, disposable SQLite-backed Durable Objects, synthetic public repositories and a `MOCK_GITHUB` service binding. Global outbound requests are blocked and fail the test. No live webhook, token, Checks API write or deployment configuration.

`POST /webhook` accepts up to 64 KiB. Web Crypto verifies `X-Hub-Signature-256` over the original bytes before parsing. The fixture supplies a delivery UUID and a `pull_request` event (`opened`, `reopened` or `synchronize`) for a public, same-repository PR. Forks, malformed payloads and unsupported events are rejected. The App reads the open PR before and after the shared URL analyzer. It passes the **signed base and head commit IDs as explicit overrides** to `openGitHub`, not moving branches, a synthetic merge or the default URL merge base. The [adapter limits](../github/README.md) apply, plus two bounded PR metadata reads. No submitted code or configuration is executed.

One object per installation, repository ID and PR number reserves the delivery ID and signed SHA pair in memory before any I/O. A concurrent duplicate returns immediately, while different revisions can proceed independently. The object persists completed delivery IDs and checked SHA pairs, not source or results. `duplicate` and `stale` have no check. A failed transfer before a report returns `incomplete` without a check and permits retry. If a config or dependency transfer fails transiently, other Workers are still checked. The incomplete preview has `retryable: true` and does not consume the delivery ID or SHA pair. A report produces a JSON `check` preview for the pinned head, never a write. Only complete `no_breaking_changes` coverage can succeed. For example, changing `Value` from `string` to `number` fails with `ParameterTypeChanged` at `src/api.ts:4:7`. The first 50 findings link to pinned sources; removed classes link to base instead of annotating unrelated head lines. Partial reports keep findings and explain gaps.

**Owner decisions before any live integration:** review repository scope, fork policy, event selection and secret handling. Minimum prospective repository permissions are Metadata read, Pull requests read and Contents read; only publishing check runs would need Checks write. No contents write, Actions or administration access. Separately approve App registration, installation and a deployment. First design short-lived installation authentication, asynchronous delivery acknowledgement, retry and deduplication retention, a final freshness check before idempotent writes, and safe rendering and size limits for untrusted output. The synchronous local object and mock transport are not a production queue or publisher.

## Request and report contract

`POST /compare` takes UTF-8 JSON `{ base: Revision, head: Revision }`. A `Revision` has `entrypoints: string[]` and `files: [path: string, source: string][]`. These are **pairs**, not a JSON object: duplicate names must survive transport for validation. No extra fields. In another Worker handler, `compare(bytes: Uint8Array): Response` in `src/worker.ts` accepts the same encoded body.

```js
const entry = `import { DurableObject } from 'cloudflare:workers';
import type { Input as Value } from '../../shared';
export class Counter extends DurableObject {
  put(value: Value): void {}
}`;
const revision = (type) => ({
  entrypoints: ['services/store/api.ts'],
  files: [
    ['services/store/api.ts', entry],
    ['shared/index.ts', `export type { Payload as Input } from './model.js';`],
    ['shared/model.ts', `export type Payload = ${type};`],
  ],
});
const response = await worker.dispatchFetch('http://localhost/compare', {
  method: 'POST',
  body: JSON.stringify({ base: revision('string'), head: revision('number') }),
});
const report = await response.json();
if (!response.ok) {
  throw new Error(report.error);
}
// report.breaking_changes[0].type === 'ParameterTypeChanged'
// report.breaking_changes[0].location.line === 4
```

- **200**, including breaking results: `scope: 'explicit-rpc-signatures'`, `coverage: { base: RpcClass[], head: RpcClass[] }`, `summary: { classes_checked: number, breaking_changes_count: number }` and `breaking_changes: BreakingChange[]`. Each `RpcClass` has `file_path`, `name` and `methods: string[]`. Paths refer to definitions, not barrels. The summary and changes use native Tenet JSON (`core/src/types.rs`), including `type`, `class_name`, `file_path`, variant-specific fields and optional one-based `location: { line, column }`. Link class removals to base, other changes to head. A removed method points to the surviving class. For a removed parameter, the Worker points to the surviving method in head rather than the old parameter in base.
- **422** `{ error: string }`: invalid input, incomplete graph, unsupported syntax, unresolved symbol, limit or Wasm failure. **413** `{ error: string }`: body over 128 KiB across both revisions. Never interpret a non-200, a trap or a missing report as compatible. Zero changes on 200 only covers the listed declarations, not caller safety or TypeScript correctness.

## What the comparison covers

Pass the original repository-relative paths for each immutable revision. Supply each root and the complete reachable closure of static imports and re-exports, including unchanged files outside the Worker package. For lazy providers, check the tree for **all** candidates before fetching blobs; omitting a competing path can hide ambiguity. Keep SHA, links, binding metadata and discovery gaps outside this request. A truncated tree, missing blob or unexamined Worker is not a complete repository check.

- Per revision: at most 256 `.ts`, `.tsx` or `.d.ts` files, 512 bytes per path, 2 MiB source and 4,096 static module requests. The smaller HTTP cap applies first. All paths and duplicate canonical names are validated; only reachable files are parsed. No absolute paths, root escapes or package resolution. Relative imports accept explicit extensions, `.js` substitution, extensionless files and directory indexes. Ambiguity fails rather than picking a candidate.
- `tenet_core::revision::Revision::resolve_explicit_rpc_signatures()` collects module-local declarations with `SnapshotData::from_program`, then follows named imports, aliases and named re-exports in the defining module. File cycles are fine; recursive types and cyclic symbol chains fail. Resolution is limited to 32 levels and 4,096 visited type nodes across declarations and signatures. The native CLI retains its own project resolver and checker.
- Each root must expose one or more uniquely named classes directly extending an unaliased `DurableObject` or `WorkerEntrypoint` from `cloudflare:workers`. No hidden, renamed, duplicate or default class exports. Changed roots for a surviving class and changed superclasses fail. The baseline must have a method.
- Unique public instance methods, optional trailing parameters and explicit return types, including async `Promise<T>`. Supported types include strings, numbers, booleans, literals, `null`, `undefined`, `void`, arrays, property objects, interfaces and non-generic aliases. No inference, overloads, fields, decorators, user generics, `ReadonlyArray`, unions, namespace imports or wildcard exports. Union-to-single and single-to-union transitions need stricter compatibility checks before enabling unions. Method bodies are parsed, not type-checked; dynamic imports and direct `require` fail.

## Isolation and persistence

Each comparison gets a new Wasm instance; each side has its own allocator and registry. The input/output buffer lasts one request. The module has no filesystem imports. Prefer direct input for one-shot checks.

For persistence, use one SQLite-backed `PROJECTS` Durable Object per immutable project pair, directly via the binding. **PUT `/compare`** with the same body validates before storing one file (204; overwrite 409). **GET `/compare`** reads it and recomputes the same report (422 if absent). Neither route is exposed by the outer Worker. A single upload avoids mixing partial revisions or using untrusted paths on the mount.

```js
const projects = await worker.getDurableObjectNamespace('PROJECTS');
const project = projects.get(projects.newUniqueId());
const url = 'http://localhost/compare';
await project.fetch(url, {
  method: 'PUT',
  body: JSON.stringify({ base: revision('string'), head: revision('number') }),
});
const stored = await project.fetch(url); // 200, same ParameterTypeChanged
```

The `worker-fs-mount@0.3.0` aliases intercept **JS** `node:fs` and `node:fs/promises`, not Rust `std::fs`. Synchronous operations run inside the owner with `withMounts` and `durable-object-fs@2.0.0`'s `LocalDOFilesystem(ctx.storage)` per request.

## Evidence and remaining work

Local workerd matched native JSON including locations for unchanged, additive, removed-method, transitive parameter and multi-root nested `Promise<Value[]>` return changes. Both rejected malformed syntax. Native reported zero changes for a missing import that the Worker rejected. With an extra alias between the return element and its interface, native missed a changed imported property; the portable registry retained its defining module and reported the change.

One `node benchmark.mjs` run (Rust 1.99.1, Miniflare 4.20260630.0): Wasm 902,022 bytes (322,798 gzip), bundled JS 46,440 bytes (16,783 gzip). The three-file parameter change used 1,245,184 bytes of Wasm linear memory after comparison. Thirty sequential warm `dispatchFetch` round trips including body consumption measured 3.61 ms median, 5.24 ms p95. These are local wall times, **not** CPU or peak isolate memory. Production fit against [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) (64 MiB uncompressed bundle, 128 MB isolate, one second startup) is unverified.

1. Resolve static `tsconfig` inheritance, path mappings and package exports against pinned tree metadata. Compare candidate selection and missing/ambiguous diagnostics with native before accepting package imports. Never run configs or install project dependencies.
2. The [tsrs experiment](../tests/tsrs-wasm/README.md) is a separate WASI compiler using a synthetic ambient base and fixture-specific declaration output. It cannot yet supply a complete Workers declaration graph with original spans. Provide trusted SDK declarations, validate every emitted module, map positions back to source and test two compiler instances plus the differ under load. Fail on diagnostics or missing outputs; do not retry failed checks as syntax-only comparisons.
3. For caller coverage, map static service and Durable Object bindings to exported classes per environment. Compare actual call sites in both rollout directions, reporting unresolved bindings and unexamined callers separately from signature findings.
