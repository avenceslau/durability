# Tenet

Tenet compares the TypeScript RPC APIs of `DurableObject` and `WorkerEntrypoint` classes. A type check of the current checkout can pass even when a deployment would break an older caller. Tenet compares both versions so you can decide whether to keep an old method, widen a parameter, or deploy a callee first.

For example, changing `read(id: string | number)` to `read(id: string)` breaks older callers that pass a number. Changing it in the opposite direction is compatible. For return types the direction reverses: adding `null` to a previously non-null result breaks callers that assume a value.

## Install

```sh
npm install --save-dev @durability/tenet
npx tenet --version
```

Use `npx tenet` for a project install, or `npm install --global @durability/tenet` to put `tenet` on your PATH.

You'll need **Node.js 22+** for the launcher. It selects a binary using Node's OS and architecture:

- macOS on Apple Silicon or Intel (arm64/x64).
- Linux arm64/x64 with glibc and libgcc. Plan on Ubuntu 22.04 (glibc 2.35) or newer. Alpine/musl is not supported.
- Windows x64. You may need the Microsoft Visual C++ x64 runtime.

Every install includes all five binaries and the TypeScript checker. Budget roughly 50 MB to download and over 100 MB on disk. No install script, separate binary download, Rust toolchain or TypeScript server is needed.

## Check a change

Run these commands from the Worker project's Git root. Use the ref that represents the version your callers still use.

```sh
tenet check origin/main
tenet check origin/main --format json
```

`check` needs the base ref available locally. It prepares a Git worktree and can run your project's package manager to install dependencies. Use `--no-install` to skip installation if dependencies are already available. For two existing directories, use `tenet --base ./previous --head ./current`.

For a release baseline, save the public declarations before editing and compare them to the new source:

```sh
tenet snapshot --dir ./worker --out ./baseline.d.ts
tenet --base ./baseline.d.ts --head ./worker
```

Comparison exit codes: **0** means no breaking changes detected, **1** means an incompatibility was found, and **2** means the check could not complete.

With [workspace call-site filtering](https://github.com/avenceslau/durability/blob/main/tools/tenet/docs/monorepos.md#incomplete-call-site-coverage), exit **2** can still include confirmed findings. Check the exit code even if the report parses successfully.

## Scope

- Checks include removed or hidden methods, required parameters, narrower inputs, wider outputs, and removed overloads.
- In [supported workspaces](https://github.com/avenceslau/durability/blob/main/tools/tenet/docs/monorepos.md), Tenet can connect calls to Wrangler bindings and flag [new calls that older deployments cannot serve](https://github.com/avenceslau/durability/blob/main/tools/tenet/docs/forwards-compat.md). Use `--env` to select the relevant environment.
- This is static analysis. Dynamic receivers and wrappers can hide calls, and matching signatures cannot prove that behavior is unchanged. Tenet does not validate storage migrations, run Workers, or change deployments.

See [editor setup](https://github.com/avenceslau/durability/blob/main/tools/tenet/docs/editor-setup.md) and [type checking](https://github.com/avenceslau/durability/blob/main/tools/tenet/docs/tsrs-integration.md) for configuration.

## Development

Tenet builds independently of the pnpm workspace. With Rust 1.99+ and Cargo, from the repository root:

```sh
cargo test --locked --manifest-path tools/tenet/Cargo.toml
cargo run --locked --manifest-path tools/tenet/Cargo.toml -- \
  --base tools/tenet/tests/fixtures/method_removed/base \
  --head tools/tenet/tests/fixtures/method_removed/head
```

The example intentionally exits with code 1: the new version no longer exports `MyDurableObject.handleMessage`.

For npm releases, see the [release instructions](https://github.com/avenceslau/durability/tree/main/tools/tenet/npm).
