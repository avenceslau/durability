---
title: Development and releases
description: Build Tenet from source, verify the native package and publish the tested npm artifact.
---

## Build and test

[Tenet's Rust crate](https://github.com/avenceslau/durability/tree/main/tools/tenet) builds independently of the pnpm workspace. Use Rust 1.99+ and Cargo with access to the pinned tsrs Git revision. From the Durability repository root:

```sh
cargo test --locked --manifest-path tools/tenet/Cargo.toml
cargo run --locked --manifest-path tools/tenet/Cargo.toml -- \
  --base tools/tenet/tests/fixtures/method_removed/base \
  --head tools/tenet/tests/fixtures/method_removed/head
```

The example intentionally exits **1**: head removes `MyDurableObject.handleMessage`. The default `bundled-tsrs` feature links the checker into Tenet. Update all tsrs crates together at the same revision. For non-default builds, see [external checker setup](/tenet/type-checking/).

## Verify the npm package

Tenet ships as a single `@durability/tenet` tarball, outside Changesets. Cargo metadata supplies the version. The [Tenet overview](/tenet/) supplies the npm README; keep its source in `docs/src/content/docs/tenet/index.md` plain Markdown with root-relative site links.

[Release Tenet](https://github.com/avenceslau/durability/actions/workflows/release-tenet.yaml) builds natively on Linux and macOS (arm64 and x64) and Windows x64. Release builds vendor libgit2 without SSH or HTTPS, link zlib statically and disable vcpkg discovery. Each runner checks dynamic dependencies. To inspect a Linux build from `tools/tenet`:

```sh
LIBZ_SYS_STATIC=1 CARGO_PROFILE_RELEASE_STRIP=symbols cargo build --release --locked --bin tenet
readelf -d target/release/tenet | grep NEEDED
```

To reproduce packaging, extract all five native artifacts under `tools/tenet/target/native/`, preserving directories such as `linux-x64/tenet` and `win32-x64/tenet.exe`. With Node.js 24 and Cargo, from `tools/tenet`:

```sh
node npm/stage.ts
npm pack ./target/npm --pack-destination target
```

The workflow packs once, then installs that tarball offline with scripts disabled on every target. Review the installed CLI's version and exit-code checks (0, 1 and 2). Pull requests validate only. Neither pushes nor tags publish.

## First publication

Run **Release Tenet** manually on `main` with **publish** unchecked. After all five smoke tests pass, download and unzip the `tenet-npm` artifact. A maintainer with npm scope access publishes that exact tarball once, without rebuilding it. For version 0.0.1:

```sh
npm publish ./durability-tenet-0.0.1.tgz --access public
```

Configure npm trusted publishing for `avenceslau/durability`, workflow `release-tenet.yaml`, environment `npm`. Restrict that GitHub environment to `main` and require reviewer approval. Only the publish job needs OIDC; no stored npm token is required.

## Subsequent releases

1. Bump `version` in `tools/tenet/Cargo.toml`, run `cargo check` in that directory and commit the manifest and updated `Cargo.lock`.
2. After merge, run **Release Tenet** on `main` with **publish** checked.
3. Review the smoke tests and package size before approving the `npm` environment. The job publishes the tested tarball with provenance, without repacking.
