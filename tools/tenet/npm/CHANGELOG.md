# @durability/tenet

## 0.1.0

### Minor Changes

- f452ca3: Read Worker names, entry points and bindings from `cloudflare.config.ts`. Tenet runs it with Node.js and your project's `@cloudflare/config`. If a package also has a Wrangler config, that one is used.

### Patch Changes

- a339ea0: Speed up repeated `tenet check` runs by reusing declarations from unchanged baseline files. Tenet still resolves types, checks callers and runs requested migration checks on every comparison. `--no-cache` bypasses reuse.
- c27db93: Speed up builds from source by skipping unused Oxc features, including minification and code generation.
- 932d420: Find more RPC classes: ones that extend the result of a function (`extends withLogs(Room)`), are exported as a wrapped constant (`export const Room = instrument(RoomBase)`), or inherit through a cast, a shared package or a library's bundled declarations. Changes to inherited methods are now linked to callers of the subclass.

  Upgrading can surface changes in classes that Tenet previously skipped.

- e69d6d9: Include Workers configured with `cloudflare.config.ts` and their bindings in `--env production` checks. Previously, a workspace with a matching Wrangler environment could pass even when one of these Workers removed a method its callers still used.
- 934cb7d: Resolve RPC types and base classes when a package's declarations import or re-export from paths ending in `.ts` or `.tsx` but the package ships only the corresponding `.d.ts` files.
- ed1a120: Fix `tenet --migrations` reporting incomplete analysis when a migration object is exported directly with `export default` and imported into a migration list. Tenet now checks it just like a named constant, without running application code.
- 479a846: Fix `tenet check` failing when another linked worktree has already cached the same commit. Linked worktrees now share the cached baseline, which is locked while a check uses it, and cached checks no longer leave a `tenet-<sha>` branch behind.
- dacf265: Add an opt-in `--migrations` flag to `tenet check` and `tenet --base --head`. It reads the SQLite migrations an application passes to Durability's `migrate()` and `DurabilityScheduler.define()`, and those of the built-in primitives it uses. It then replays base → head → base → head on empty in-memory databases. It reports migrations that change after they shipped, scripts that fail and rollbacks that the base version refuses. Migrations it can't read exit 2.

  **Nothing breaks:** checks without the flag are unchanged.

- 9e518c2: Fix `tenet --migrations` reporting Node.js built-ins such as `assert` and `fs/promises` as missing packages when imported without the `node:` prefix.
- 2e079ac: Stop a workspace check from failing because of parts of the workspace without RPC classes: directories that no workspace pattern can match, Workers that only serve static assets, and `fetch()` calls to a Worker without an entrypoint class. Recognize static Cloudflare Vite sites without an explicit assets directory and check RPC methods when the plugin sets a literal TypeScript entry point.
- 83dd4dd: Stop reporting types that didn't change. Results no longer depend on the order files are read in, and a namespaced type such as `Rpc.Serializable` no longer counts as changed when only one checkout has its generated declarations.
- ea4e3bf: Check Workers for RPC changes when `cloudflare.config.ts` omits the entry point and the Cloudflare Vite plugin supplies `config.entrypoint`. Tenet previously skipped these Workers as static sites.
- 78180b6: Speed up workspace comparisons by sharing the bundled type checker across packages in each revision and reusing parsed Worker sources. Resolve TypeScript path aliases from the importing file so packages can use different definitions for the same alias.
- 8bfd5d7: Use explicit TypeScript paths for local imports and rewrite them to JavaScript when building the published packages. Tenet now runs its embedded configuration loader as TypeScript. Public package imports are unchanged.

## 0.0.2

### Patch Changes

- 2f4e619: Use the Tenet setup guide as the npm README and link to the documentation for checking RPC compatibility during gradual deployments and rollbacks.
