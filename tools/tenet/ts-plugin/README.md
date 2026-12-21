# tenet-ts-plugin

TypeScript Language Service Plugin for Tenet - provides real-time backwards compatibility checking for `DurableObject` and `WorkerEntrypoint` classes directly in your editor.

## Installation

Install the CLI and build the plugin from `tools/tenet`:

```bash
npm install --global @durability/tenet
pnpm --dir ts-plugin install --frozen-lockfile
pnpm --dir ts-plugin build
```

From the TypeScript project, run `pnpm add -D link:/path/to/tenet/ts-plugin`.

**Windows x64:** The plugin starts Tenet without a shell, so it cannot use npm's `tenet.cmd` shim. Run `npm root --global` and set [`tenetPath`](#configuration) in `tsconfig.json` to `<that directory>/@durability/tenet/bin/win32-x64/tenet.exe`. Use forward slashes in the JSON path.

## Usage

Add the plugin to your `tsconfig.json`:

```json
{
  "compilerOptions": {
    "plugins": [
      {
        "name": "tenet-ts-plugin"
      }
    ]
  }
}
```

### VS Code Setup

VS Code uses its own TypeScript version by default. To use workspace TypeScript (which loads plugins):

1. Open VS Code settings (Cmd/Ctrl + ,)
2. Search for "typescript.tsdk"
3. Set it to `node_modules/typescript/lib`

Or add to `.vscode/settings.json`:

```json
{
  "typescript.tsdk": "node_modules/typescript/lib",
  "typescript.enablePromptUseWorkspaceTsdk": true
}
```

## Configuration

The plugin accepts the following options:

```json
{
  "compilerOptions": {
    "plugins": [
      {
        "name": "tenet-ts-plugin",
        "baseRef": "origin/main",
        "enabled": true,
        "tenetPath": "/path/to/tenet",
        "timeout": 5000
      }
    ]
  }
}
```

| Option      | Type    | Default         | Description                      |
| ----------- | ------- | --------------- | -------------------------------- |
| `baseRef`   | string  | `"origin/main"` | Git reference to compare against |
| `enabled`   | boolean | `true`          | Enable/disable the plugin        |
| `tenetPath` | string  | auto-detect     | Path to tenet binary             |
| `timeout`   | number  | `5000`          | Timeout for tenet requests (ms)  |

## How It Works

The plugin:

1. Spawns the Tenet LSP server as a subprocess
2. Intercepts TypeScript's semantic diagnostics
3. Queries Tenet for breaking changes by comparing the current file against the git baseline
4. Adds any detected breaking changes as TypeScript errors

## Example

If you have a `DurableObject` class and you remove a public method:

```typescript
// Before (in origin/main):
export class MyDurableObject extends DurableObject {
  async getData(): Promise<string> {
    return 'data';
  }
}

// After (your local changes):
export class MyDurableObject extends DurableObject {
  // getData() removed - BREAKING CHANGE!
}
```

You'll see an error in your editor:

```
Breaking change: Method 'getData' was removed from class 'MyDurableObject'
```

## Debugging

Enable debug logging by setting the `TENET_DEBUG` environment variable:

```bash
TENET_DEBUG=1 code .
```

Or check the TypeScript Server Log in VS Code:

- Open Command Palette (Cmd/Ctrl + Shift + P)
- Run "TypeScript: Open TS Server Log"
- Look for lines prefixed with `[tenet]`

## Comparison with Standalone LSP

| Feature        | TS Plugin                 | Standalone LSP             |
| -------------- | ------------------------- | -------------------------- |
| Setup          | Add to tsconfig.json      | Configure LSP client       |
| Editor support | Any editor using tsserver | Editors with LSP support   |
| Diagnostics    | Integrated with TS errors | Separate diagnostic source |
| Performance    | Per-request               | Persistent connection      |

Use the TS plugin for:

- Simple setup in VS Code
- Integrated error experience

Use the standalone LSP for:

- Editors without tsserver (Helix, etc.)
- Custom LSP configurations
- CI/CD pipelines

## License

MIT
