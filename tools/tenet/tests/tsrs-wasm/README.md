# Checking inferred RPC types in local workerd

The pinned tsrs compiler can check a small, in-memory project in workerd. This opt-in test compares **declaration emit**, not a Wasm port of Tenet's language service or compatibility checker. It accepts only named synthetic fixtures and never runs their TypeScript.

## Reproduce

From the repository root with Node 24, npm, pnpm, Rust 1.99.1 with `wasm32-wasip1`, and `cargo-gc`:

```sh
pnpm install --frozen-lockfile
tools/tenet/tests/tsrs-wasm/run.sh
```

Use the default native Cargo target layout. The script builds Tenet, reads the resolved `tsrs_project` revision from Cargo metadata and archives that commit from Cargo's Git checkout into a temporary directory. It builds upstream `tsrs_wasm` there with its own lockfile, installs the test dependencies there with npm scripts disabled, lints and typechecks the host, runs Miniflare and removes the scratch directory. No Wasm binary or Cloudflare account required.

`Counter.read()` calls `load()` from `./data`. Changing only `load`'s body changes the emitted method from `Promise<string>` to `Promise<number>`, matching native `tenet --base base --head head --format json` (`ReturnTypeChanged`). The same caller assigning the result to `Promise<string>` passes on base and fails on head (TS2322). Missing imports (TS2307) and malformed input (TS1109) also fail without a declaration. Only the Node test launches native Tenet.

## Which target?

At `oxc-project/tsrs` revision `5f92808bc92bb97b06212153ab73d28d551c0b9b`, these probes from the upstream root distinguish compilation from runtime support (also requires `wasm32-unknown-unknown`):

```sh
cargo gc check --locked --target wasm32-unknown-unknown \
  -p tsrs_checker -p tsrs_compiler -p tsrs_vfs -p tsrs_ls -p tsrs_project
cargo gc tree --locked --target wasm32-unknown-unknown -p tsrs_wasm -i tsrs_fswatch
cargo gc check --locked --target wasm32-unknown-unknown -p tsrs_wasm
```

The first passes, but Tenet's native adapter uses OS files and a thread with a 512 MiB stack. `tsrs_project` sessions also use clocks, background workers and timers. The last command fails with E0425: `libc::ENOTDIR` at `crates/tsrs_fswatch/src/watcher.rs:892` via `tsrs_wasm → tsrs_execute → tsrs_fswatch`.

Instead, build `tsrs_wasm → tsrs_execute → tsrs_compiler → tsrs_checker` for `wasm32-wasip1` as in `run.sh`. `tsrs_core::NO_THREADS` keeps the compiler pool on the calling thread. Import the precompiled module as `CompiledWasm` (workerd rejects Wasm bindings for module scripts). Upstream `npm/tsrs-wasm/core.js` supplies WASI callbacks without preopened directories and `tsrs_host.fs`/`fs_take` over `memoryFileSystem`. No native filesystem, thread spawn or process launch in the Worker. `runTsc` creates a fresh instance per revision.

## Local cost

One Linux x64 run with Miniflare 4.20260630.0 and workerd 1.20260630.1: **11,623,527 bytes Wasm** (3,023,270 gzip) including the standard libraries, plus **24,720 bytes JS** (10,328 gzip). Each row measures base, one revision per request. Warm times are 30 sequential `dispatchFetch` round trips including body consumption.

| Configuration                                                 | Linear memory (bytes) | First request | Warm median | Warm p95 |
| ------------------------------------------------------------- | --------------------: | ------------: | ----------: | -------: |
| 4 MiB stack, 64 MiB ceiling, ES2022                           |            22,478,848 |        137 ms |       32 ms |    38 ms |
| Remove `--lib es2022` (include DOM)                           |            42,205,184 |        362 ms |      196 ms |   236 ms |
| Keep ES2022, remove stack and memory overrides (80 MiB stack) |           102,170,624 |        174 ms |       36 ms |    49 ms |

[Workers limits](https://developers.cloudflare.com/workers/platform/limits/) allow 64 MiB uncompressed code, 128 MB per isolate including JS and concurrent requests, and one second of startup. Linear memory is not isolate peak. The first request starts **after** `worker.ready`; local wall time measures neither startup nor CPU. Don't assume the 10 ms Free HTTP CPU budget fits. Paid defaults to 30 seconds; production fit remains unverified.

## Integration boundary

Keep the compiler separate from the portable Rust differ. Supply a bounded, canonical revision map, explicit roots and trusted ambient declarations. Check with `--noEmitOnError --emitDeclarationOnly`, then pass the emitted declaration graph to Tenet's declaration reader. Require complete resolution and keep the original sources for locations and caller analysis. A diagnostic, trap, missing output or unsupported declaration must stop comparison, not trigger a syntax-only retry.

The fixture supplies only an ambient `DurableObject` base class, not the Workers SDK. Package resolution, arbitrary configs, source mapping, deep recursion with the smaller stack, and feeding the declarations into the portable differ aren't tested here. A successful emit alone says nothing about compatibility.
