# Type resolution with tsrs

Tenet uses oxc for parsing and local resolution. For types that need evaluation, such as `z.infer`, mapped types and utility types, it asks [tsrs](https://github.com/oxc-project/tsrs) for the type at a source position. Caller detection also uses hovers to identify RPC receivers. If initialization fails, Tenet reports an error rather than comparing incomplete signatures.

## Bundled tsrs

The default `bundled-tsrs` feature links the Rust project and language service libraries. No Go compiler, separate checker binary or npm installation is needed for the checker. Build with Rust 1.99 or later. Update the tsrs dependencies in `Cargo.toml` together; they share the same v0.18.0 revision.

`src/type_checker/native.rs` owns a `tsrs_project::Session` on a worker thread. Tenet sends typed Rust values to that thread, which calls `get_language_service` and `provide_hover` directly. This keeps recursive type checking on a dedicated stack and lets the caller time out. There is no language server, pipe or JSON-RPC on this path. The session uses bundled TypeScript libraries, UTF-16 positions and no automatic type acquisition.

Both paths open deferred files on first hover, cache results by URI and position, and set the maximum hover length to 1,000,000 characters to avoid truncating large types. The parser still consumes the hover text, so type resolution and caller detection share the same input format.

Requests time out after five seconds by default. Override this with `--tsrs-timeout 10` or `"tsrsTimeout": 10` in `tenet.json`. The CLI takes precedence. Restart the editor language server after changing the project setting.

## External tsrs

For process isolation, pass `--tsrs-path /path/to/tsrs`. Only the external backend (`src/type_checker/transport.rs`) launches `tsrs --lsp --stdio` and uses JSON-RPC. This is independent of the `tenet lsp` server that editors connect to.

With `--no-default-features`, Tenet requires `tsrs` on `PATH` or an explicit `--tsrs-path`. Neither the CLI nor the editor searches the workspace for a binary. To use a trusted project dependency, pass `--tsrs-path ./node_modules/.bin/tsrs`.

## Migrating from tsgo

Remove `--checker` and `--use-tsgo` from scripts. The old selectors are accepted for compatibility but cannot start tsgo. Remove `--tsgo-path` and replace `--tsgo-timeout` with `--tsrs-timeout`. In `tenet.json`, remove `checker` and move any desired `tsgoTimeout` value to `tsrsTimeout`; the old keys are ignored.
