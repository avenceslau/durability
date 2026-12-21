# Tenet Editor Setup

Tenet provides an LSP server for real-time detection of breaking changes in DurableObject and WorkerEntrypoint classes.

## Installation

Install the CLI on the editor's PATH and check the [platform requirements](../README.md#install):

```bash
npm install --global @durability/tenet
tenet --help
```

If your editor cannot run npm shims (notably `.cmd` files on Windows), point it directly at the executable under `@durability/tenet/bin/<platform>-<arch>/` in the global module directory printed by `npm root --global`.

### Verify LSP Works

```bash
# Should start and wait for JSON-RPC input (Ctrl+C to exit)
tenet lsp
```

### Type resolution with tsrs

Tenet bundles [tsrs](https://github.com/oxc-project/tsrs) (the Rust port of TypeScript 7) for accurate resolution of complex types like:

- Zod schemas (`z.infer<typeof schema>`)
- Utility types (`Partial<T>`, `Omit<T, K>`, `Pick<T, K>`)
- Conditional types and mapped types

Tenet runs tsrs in-process by default. If it fails to initialize, Tenet reports an error (shown in the editor) instead of falling back to oxc-only resolution.

---

## Neovim Setup

### Using nvim-lspconfig

Add the following to your Neovim configuration:

```lua
-- In your init.lua or lua/plugins/lsp.lua

local lspconfig = require('lspconfig')
local configs = require('lspconfig.configs')

-- Register tenet as a custom LSP
if not configs.tenet then
  configs.tenet = {
    default_config = {
      cmd = { 'tenet', 'lsp' },
      filetypes = { 'typescript', 'typescriptreact' },
      root_dir = lspconfig.util.root_pattern('.git', 'package.json', 'tsconfig.json'),
      settings = {
        tenet = {
          -- Git reference to compare against (default: origin/main)
          baseRef = 'origin/main',
          -- Enable/disable the server
          enabled = true,
        },
      },
    },
  }
end

-- Set up the server
lspconfig.tenet.setup({
  on_attach = function(client, bufnr)
    -- Optional: Add keybindings or other on_attach behavior
    vim.notify('Tenet LSP attached', vim.log.levels.INFO)
  end,
})
```

### Using lazy.nvim

```lua
{
  'neovim/nvim-lspconfig',
  config = function()
    local lspconfig = require('lspconfig')
    local configs = require('lspconfig.configs')

    if not configs.tenet then
      configs.tenet = {
        default_config = {
          cmd = { 'tenet', 'lsp' },
          filetypes = { 'typescript', 'typescriptreact' },
          root_dir = lspconfig.util.root_pattern('.git', 'package.json'),
          settings = {
            tenet = {
              baseRef = 'origin/main',
              enabled = true,
            },
          },
        },
      }
    end

    lspconfig.tenet.setup({})
  end,
}
```

### Manual Setup (without lspconfig)

```lua
vim.api.nvim_create_autocmd('FileType', {
  pattern = { 'typescript', 'typescriptreact' },
  callback = function()
    vim.lsp.start({
      name = 'tenet',
      cmd = { 'tenet', 'lsp' },
      root_dir = vim.fs.dirname(vim.fs.find({ '.git', 'package.json' }, { upward = true })[1]),
      settings = {
        tenet = {
          baseRef = 'origin/main',
          enabled = true,
        },
      },
    })
  end,
})
```

---

## VS Code Setup

### Automatic Setup (Recommended)

From your project directory, run:

```bash
tenet setup vscode
```

This installs the Tenet VS Code extension, which registers tenet as a native language server for TypeScript and TSX files. No `tsconfig.json` changes required — editor config only.

After running, reload VS Code to activate the Tenet language server.

If `code` is not on your PATH, the .vsix will be written to `~/.cache/tenet/tenet.vsix` with instructions for manual installation.

### Manual Setup: TypeScript Plugin

The TypeScript language service plugin integrates directly with tsserver and shows breaking changes as TypeScript errors.

1. [Build and link the plugin from source](../ts-plugin/README.md#installation).

2. Add to your `tsconfig.json`:

   ```json
   {
     "compilerOptions": {
       "plugins": [
         {
           "name": "tenet-ts-plugin",
           "baseRef": "origin/main"
         }
       ]
     }
   }
   ```

3. Configure VS Code to use the workspace TypeScript version:

   Add to `.vscode/settings.json`:

   ```json
   {
     "typescript.tsdk": "node_modules/typescript/lib",
     "typescript.enablePromptUseWorkspaceTsdk": true
   }
   ```

4. Restart VS Code or reload the TypeScript server (Cmd/Ctrl + Shift + P → "TypeScript: Restart TS Server")

**Plugin Configuration Options:**

```json
{
  "compilerOptions": {
    "plugins": [
      {
        "name": "tenet-ts-plugin",
        "baseRef": "origin/main", // Git ref to compare against (branch, tag, or commit)
        "enabled": true, // Enable/disable the plugin
        "tenetPath": "/path/to/tenet", // Optional: explicit path to tenet binary
        "timeout": 5000 // Timeout for tenet requests (ms)
      }
    ]
  }
}
```

**Note:** The plugin requires the `tenet` binary to be installed. It will look for it in:

- Your PATH
- `node_modules/.bin/tenet`
- `~/.cargo/bin/tenet`
- `target/release/tenet` or `target/debug/tenet` (for development)

### Alternative: Standalone LSP with Generic LSP Client

If you prefer to use the standalone LSP server instead of the TypeScript plugin:

1. Install the [glsp](https://marketplace.visualstudio.com/items?itemName=AntimDikit.glsp) extension

2. Add to your VS Code settings (`.vscode/settings.json` or user settings):

```json
{
  "glsp.languageServers": [
    {
      "name": "tenet",
      "command": "tenet",
      "args": ["lsp"],
      "languages": ["typescript", "typescriptreact"],
      "initializationOptions": {
        "tenet": {
          "baseRef": "origin/main",
          "enabled": true
        }
      }
    }
  ]
}
```

### Alternative: Creating a Custom VS Code Extension

For a more integrated experience, create a minimal VS Code extension:

1. Create a new directory for the extension:

```bash
mkdir tenet-vscode && cd tenet-vscode
npm init -y
npm install vscode-languageclient
```

2. Create `package.json`:

```json
{
  "name": "tenet-vscode",
  "displayName": "Tenet",
  "description": "TypeScript API backwards compatibility checker",
  "version": "0.1.0",
  "engines": { "vscode": "^1.75.0" },
  "activationEvents": ["onLanguage:typescript", "onLanguage:typescriptreact"],
  "main": "./out/extension.js",
  "contributes": {
    "configuration": {
      "title": "Tenet",
      "properties": {
        "tenet.baseRef": {
          "type": "string",
          "default": "origin/main",
          "description": "Git reference to compare against"
        },
        "tenet.enabled": {
          "type": "boolean",
          "default": true,
          "description": "Enable/disable Tenet"
        }
      }
    }
  }
}
```

3. Create `src/extension.ts`:

```typescript
import * as vscode from 'vscode';
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
} from 'vscode-languageclient/node';

let client: LanguageClient;

export function activate(context: vscode.ExtensionContext) {
  const config = vscode.workspace.getConfiguration('tenet');

  const serverOptions: ServerOptions = {
    command: 'tenet',
    args: ['lsp'],
  };

  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      { scheme: 'file', language: 'typescript' },
      { scheme: 'file', language: 'typescriptreact' },
    ],
    initializationOptions: {
      tenet: {
        baseRef: config.get('baseRef', 'origin/main'),
        enabled: config.get('enabled', true),
      },
    },
  };

  client = new LanguageClient(
    'tenet',
    'Tenet Language Server',
    serverOptions,
    clientOptions
  );

  client.start();
}

export function deactivate(): Thenable<void> | undefined {
  if (!client) {
    return undefined;
  }
  return client.stop();
}
```

4. Build and install:

```bash
npm run compile
# Then copy to VS Code extensions folder or use vsce to package
```

---

## Zed Setup

### Automatic Setup (Recommended)

From your project directory, run:

```bash
tenet setup zed
```

This will:

1. Install the Tenet Zed extension (pre-built, no Rust toolchain needed)
2. Create a `.zed/settings.json` in your project with the tenet language server configured

After running, restart Zed to activate.

### Manual Setup

If you prefer to configure manually, the setup requires two parts:

**1. Install the Zed extension**

The Tenet Zed extension registers tenet as a language server. You can install it as a dev extension:

- In Zed: `Cmd+Shift+P` -> "zed: install dev extension"
- Select the `editors/zed/` directory from the tenet repository

**2. Add project settings**

Create `.zed/settings.json` in your project (or add to an existing one):

```json
{
  "languages": {
    "TypeScript": {
      "language_servers": ["typescript-language-server", "tenet"]
    },
    "TSX": {
      "language_servers": ["typescript-language-server", "tenet"]
    }
  }
}
```

This runs Tenet alongside the standard TypeScript language server, so you get both TypeScript IntelliSense and Tenet's breaking change detection.

---

## Configuration Options

| Option        | Type     | Default         | Description                                                             |
| ------------- | -------- | --------------- | ----------------------------------------------------------------------- |
| `baseRef`     | string   | `"origin/main"` | Git reference to compare against                                        |
| `enabled`     | boolean  | `true`          | Enable/disable the server                                               |
| `tsrsTimeout` | number   | `5`             | Timeout in seconds for tsrs requests                                    |
| `exclude`     | string[] | `[]`            | Glob patterns to exclude files from analysis (e.g., `["**/*.test.ts"]`) |

Set `tsrsTimeout` in the project's `tenet.json` and restart the language server for changes to take effect.

---

## How It Works

1. When you open a TypeScript file, Tenet fetches the baseline version from git (`origin/main` by default)
2. As you edit, Tenet compares your current code against the baseline
3. Breaking changes in DurableObject/WorkerEntrypoint classes are reported as diagnostics
4. The LSP highlights the specific identifier that changed (method name, parameter, etc.)

---

## Troubleshooting

### LSP not starting

1. Ensure `tenet` is in your PATH:

   ```bash
   which tenet
   ```

2. Test the LSP manually:

   ```bash
   echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"capabilities":{}}}' | tenet lsp
   ```

3. Check logs with `RUST_LOG=tenet=debug`:
   ```bash
   RUST_LOG=tenet=debug tenet lsp
   ```

### No diagnostics appearing

1. Make sure you're in a git repository
2. Verify the base ref exists:
   ```bash
   git rev-parse --verify origin/main
   ```
3. The file must exist in the base ref (new files won't show diagnostics)
4. Ensure the file contains a class extending `DurableObject` or `WorkerEntrypoint`

### Using a different base ref

The `baseRef` option accepts any valid git reference:

- **Branches:** `main`, `develop`, `origin/main`
- **Tags:** `v1.0.0`, `release-2024.01`
- **Commits:** `abc123def`

Configure it in your editor settings:

```lua
-- Neovim
settings = {
  tenet = {
    baseRef = 'v1.2.3',  -- Compare against a release tag
  },
}
```

```json
// tsconfig.json (TypeScript plugin)
{
  "compilerOptions": {
    "plugins": [
      {
        "name": "tenet-ts-plugin",
        "baseRef": "v1.2.3"
      }
    ]
  }
}
```

```json
// VS Code / Zed (standalone LSP)
{
  "tenet": {
    "baseRef": "v1.2.3"
  }
}
```

If the configured ref doesn't exist, Tenet falls back to: `origin/main` → `main` → `origin/master` → `master`

### Type checker not working

Check the editor’s language server log. The standard Tenet build includes tsrs and does not require a separate installation. For builds without `bundled-tsrs`, see [external tsrs lookup](tsrs-integration.md#external-tsrs).
