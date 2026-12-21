---
title: Editor setup
description: Get backward compatibility diagnostics via the Tenet language server or the TypeScript language service plugin.
---

Choose **one** integration to avoid duplicate diagnostics. Both use `tenet lsp` to compare an open TypeScript or TSX file with the same path in a Git baseline. Use the [CLI](/tenet/comparisons/) for full workspace checks, forward compatibility and CI.

## Install the language server

Install the [CLI](/tenet/) on the editor's `PATH`. Open a trusted Git repository: the server can prepare a baseline worktree and install dependencies.

```sh
npm install --global @durability/tenet
tenet --version
git rev-parse --verify origin/main
```

- **VS Code:** run `tenet setup vscode` and reload the window. This installs the bundled extension, not a TypeScript plugin. If the `code` command isn't available, install the printed VSIX via **Extensions: Install from VSIX**. Set `tenet.path` if the extension can't find the executable.
- **Zed:** run `tenet setup zed` in the project and restart Zed. It installs the bundled extension and updates `.zed/settings.json`. If Zed isn't detected, follow the printed instructions to install a dev extension.
- **Other LSP clients:** start `tenet lsp` over stdio at the Git root for TypeScript and TSX. Keep your regular TypeScript server running alongside it.

For example, in Neovim 0.11+:

```lua
vim.lsp.config('tenet', {
  cmd = { 'tenet', 'lsp' },
  filetypes = { 'typescript', 'typescriptreact' },
  root_markers = { '.git' },
})
vim.lsp.enable('tenet')
```

## TypeScript plugin instead of an editor extension

For editors using tsserver, build `tenet-ts-plugin` from the [Durability repository](https://github.com/avenceslau/durability/tree/main/tools/tenet/ts-plugin). The plugin is separate from the npm CLI and has its own lockfile outside the pnpm workspace. From the repository root:

```sh
pnpm --dir tools/tenet/ts-plugin install --ignore-workspace --frozen-lockfile
pnpm --dir tools/tenet/ts-plugin build
```

In your TypeScript project, run `pnpm add -D link:/absolute/path/to/durability/tools/tenet/ts-plugin` with the actual path. Add the plugin to `tsconfig.json`:

```json
{
  "compilerOptions": {
    "plugins": [
      {
        "name": "tenet-ts-plugin",
        "enabled": true,
        "timeout": 5000
      }
    ]
  }
}
```

The plugin adds Tenet findings to TypeScript semantic diagnostics. `enabled` defaults to true. The plugin's request `timeout` is in **milliseconds**, unlike the [checker timeout](/tenet/type-checking/). Set `tenetPath` to an absolute executable path if auto-detection fails.

On **Windows x64**, the plugin can't launch npm's `tenet.cmd` shim. Run `npm root --global` and use that directory followed by `/@durability/tenet/bin/win32-x64/tenet.exe` for `tenetPath`. Use forward slashes in JSON.

In VS Code, choose **TypeScript: Select TypeScript Version → Use Workspace Version**, then **TypeScript: Restart TS Server**. If needed, set `typescript.tsdk` to `node_modules/typescript/lib`. Check **TypeScript: Open TS Server Log** for `[tenet]` messages.

## Missing diagnostics?

Check that the editor can launch Tenet, the file existed at the baseline and the project hasn't excluded it. The server defaults to `origin/main` and can detect `origin/master`. A missing baseline can leave you without diagnostics. Inspect the language server log and restart after changing `exclude` or `tsrsTimeout` in the Git root's `tenet.json`.

Clients can send `tenet.baseRef` via `workspace/didChangeConfiguration`. The current server doesn't apply `baseRef` from initialization options alone, including the plugin's setting. For a specific release, verify with an explicit CLI ref rather than relying on editor defaults.
