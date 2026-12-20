# Tenet

Tenet compares the TypeScript RPC APIs of `DurableObject` and `WorkerEntrypoint` classes. A type check of the current checkout can pass even when a deployment would break an older caller. Tenet compares both versions so you can decide whether to keep an old method, widen a parameter, or deploy a callee first.

For example, changing `read(id: string | number)` to `read(id: string)` breaks older callers that pass a number. Changing it in the opposite direction is compatible. For return types the direction reverses: adding `null` to a previously non-null result breaks callers that assume a value.

## Try it

From the repository root, install the CLI with Rust 1.99 or later and Cargo. The default build includes the TypeScript checker. It does not require a separate TypeScript server or a deployment.

```sh
cargo install --locked --path tools/tenet
tenet --base tools/tenet/tests/fixtures/method_removed/base \
      --head tools/tenet/tests/fixtures/method_removed/head
```

This example intentionally exits with code 1: the new version no longer exports `MyDurableObject.handleMessage`.

## Check a change

Run these commands from the Worker project's Git root. Use the ref that represents the version your callers still use.

```sh
tenet check origin/main
tenet check origin/main --format json
```

`check` prepares a Git worktree and can install project dependencies. Use `--no-install` to skip installation if dependencies are already available. For two existing directories, use `tenet --base ./previous --head ./current`.

For repeated CI or developer comparisons of two clean checkouts, see the [optional private result cache](./remote-cache/README.md). It runs the directory comparison, never installs project dependencies, and leaves `tenet check` unchanged.

For a release baseline, save the public declarations before editing and compare them to the new source:

```sh
tenet snapshot --dir ./worker --out ./baseline.d.ts
tenet --base ./baseline.d.ts --head ./worker
```

Comparison exit codes: **0** means no breaking changes detected, **1** means an incompatibility was found, and **2** means the check could not complete.

With [workspace call-site filtering](./docs/monorepos.md#incomplete-call-site-coverage), exit **2** can still include confirmed findings. Check the exit code even if the report parses successfully.

## Scope

- Checks include removed or hidden methods, required parameters, narrower inputs, wider outputs, and removed overloads.
- In [supported workspaces](./docs/monorepos.md), Tenet can connect calls to Wrangler bindings and flag [new calls that older deployments cannot serve](./docs/forwards-compat.md). Use `--env` to select the relevant environment.
- This is static analysis. Dynamic receivers and wrappers can hide calls, and matching signatures cannot prove that behavior is unchanged. Tenet does not validate storage migrations, run Workers, or change deployments.

See [editor setup](./docs/editor-setup.md) and [type checking](./docs/tsrs-integration.md) for configuration.

## Development

The tool builds independently of the pnpm workspace. From the repository root:

```sh
cargo test --locked --manifest-path tools/tenet/Cargo.toml
```
