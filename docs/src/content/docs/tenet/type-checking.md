---
title: Type checking and configuration
description: Configure TypeScript resolution, checker timeouts and file exclusions for Tenet.
---

Tenet parses TypeScript with Oxc and uses [tsrs](https://github.com/oxc-project/tsrs) for types inferred from code, such as `z.infer<typeof schema>` and methods without a return type. It also uses type information to identify RPC receivers. This doesn't replace running your project's own type checker.

## What gets compared?

Tenet scans `.ts` and `.tsx` source files, skipping `node_modules` and declaration files as implementations. It looks for named classes extending `DurableObject` or `WorkerEntrypoint`, including resolvable subclasses, and compares public methods, including inherited methods it can resolve. A class can extend the result of a call, such as `extends withLogs(Room)`, or be exported as a wrapped constant, such as `export const Room = instrument(RoomBase)`. Tenet follows both by name, so an exported constant that passes an RPC class to any other function also counts as that class. It skips anonymous classes, constructors, accessors and private or protected methods. Making a public method private therefore removes it from the contract.

Keep imports, dependency types and generated declarations available in **both** versions. Explicit parameter and return types make the contract easier to review. If aliases aren't resolving, pass `--tsconfig` to `check`, a directory comparison or `snapshot`. For workspace comparisons, a relative path is resolved from each revision's root.

```sh
npx tenet check origin/main --tsconfig tsconfig.json --tsrs-timeout 10
```

Two versions of a type are compared by the values they accept, not by how they're written. Moving fields into an interface, replacing an enum with its values or using `Pick` instead of listing fields isn't a change. The rules are those of `tsc --strict`, with old arguments assigned to the new parameters and new results assigned to the old return type. Three details follow from RPC instead:

- `readonly` is ignored, because the receiver gets a copy.
- `T` and `Promise<T>` are the same result, because every RPC call is awaited.
- A method that returned `void` can return anything, because callers had no result to read.

An `any` that you write is a type like any other: returning it where callers expected a string is reported. An `any` that the checker infers often means that a declaration is missing from one checkout, so Tenet doesn't report it.

## Project defaults

Put `tenet.json` in the current directory for `check`, in the source directory for `snapshot`, or in the head directory for `--base` and `--head`. If head is a file, Tenet reads the current directory instead. Comments and trailing commas are accepted.

```json
{
  "exclude": ["**/*.test.ts", "**/fixtures/**"],
  "format": "human",
  "tsrsTimeout": 10
}
```

CLI values take precedence. On `check` and `snapshot`, repeat `--ignore` for multiple globs; the supplied list **replaces** `exclude`. Don't exclude declarations needed for caller detection. See [workspace flags](/tenet/workspaces/) for package selection and rollout settings.

## Checker setup

The npm build runs tsrs in-process. No separate TypeScript server is needed. If the CLI can't initialize the checker for source analysis, it reports an error instead of silently switching to syntax-only checks.

- Requests time out after **5 seconds** by default. Increase `--tsrs-timeout` or `tsrsTimeout` for slow projects. Restart the [editor language server](/tenet/editors/) after changing project settings.
- For process isolation, pass `--tsrs-path /path/to/tsrs` to a comparison or snapshot command. This launches an external checker over stdio, separate from `tenet lsp`. Builds without `bundled-tsrs` need tsrs on `PATH` or an explicit CLI path. Tenet doesn't search the checkout for a checker by default.
- Migrating from tsgo? Remove `--checker`, `--use-tsgo` and `--tsgo-path`. Replace `--tsgo-timeout` with `--tsrs-timeout`. In `tenet.json`, remove `checker` and rename `tsgoTimeout` to `tsrsTimeout`.
