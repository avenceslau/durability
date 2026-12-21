# Releasing Tenet

Tenet ships only as `@durability/tenet`. It does not use Changesets or the pnpm workspace. The [Release Tenet workflow](../../../.github/workflows/release-tenet.yaml) needs native GitHub runners for Linux and macOS (both architectures) and Windows x64, plus Rust 1.99 and access to the pinned tsrs Git revision.

Pull requests affecting Tenet and manual runs build all targets, pack one `tenet-npm` artifact, then install that tarball offline with scripts disabled on every target. The tests run the installed CLI and check its version and exit codes 0, 1 and 2. Pull requests cannot publish. Pushes and tags do not trigger this workflow.

## First publication

Run **Release Tenet** on `main` with **publish** unchecked (the default). Once all five smoke tests pass, download and unzip the `tenet-npm` artifact. A maintainer with access to the npm scope should publish that exact tarball once, without rebuilding it:

```sh
npm publish ./durability-tenet-1.0.0.tgz --access public
```

Configure npm trusted publishing for `avenceslau/durability`, workflow `release-tenet.yaml`, environment `npm`. Restrict the GitHub environment to `main` and configure reviewer approval. Only the publish job requests an OIDC token. No stored npm token is needed.

## Subsequent releases

1. Bump `version` in `tools/tenet/Cargo.toml` and run `cargo check` there to update `Cargo.lock`. Commit both. The npm manifest is generated from Cargo metadata.
2. After merge, run **Release Tenet** on `main` with **publish** checked. Approve the `npm` environment after reviewing the tests and package size. The job publishes the tested tarball with provenance, without repacking. Other branches and unchecked runs only validate.

## Local verification

Release builds vendor libgit2 without SSH or HTTPS. They set `LIBZ_SYS_STATIC=1` for static zlib and `VCPKGRS_DISABLE=1` to skip Windows library discovery. Each runner checks dynamic dependencies before upload. To verify on Linux, from `tools/tenet`:

```sh
LIBZ_SYS_STATIC=1 CARGO_PROFILE_RELEASE_STRIP=symbols cargo build --release --locked --bin tenet
readelf -d target/release/tenet | grep NEEDED
```

To reproduce packaging locally, download the five build artifacts into `tools/tenet/target/native/`, keeping their directory names (e.g. `linux-x64/tenet` and `win32-x64/tenet.exe`). From `tools/tenet` with Node 24 and Cargo:

```sh
node npm/stage.ts
npm pack ./target/npm --pack-destination target
```
