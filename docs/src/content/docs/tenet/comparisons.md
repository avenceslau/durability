---
title: Comparisons and CI
description: Compare a Git ref, two directories or Tenet snapshots, and handle incomplete checks in CI.
---

## Compare a Git ref with local files

Run `check` at the Git root. Pass a branch, tag or commit available locally. Without a ref, Tenet looks for `main` or `master`, preferring remote-tracking branches under `origin`. In CI, include the intended base in the checkout.

```sh
npx tenet check origin/main
npx tenet check origin/main --ignore '**/*.test.ts' --trace
```

Tenet reuses local Git worktrees and shares them between linked worktrees of the same repository. It can invoke pnpm, Yarn or npm with `--ignore-scripts` to install dependencies for the base and the current checkout. A failed frozen install can fall back to a regular install. Only run this on trusted projects.

| Option          | Effect                                                                         |
| --------------- | ------------------------------------------------------------------------------ |
| `--no-install`  | Skip dependency installation on both sides. Missing types can reduce coverage. |
| `--no-cache`    | Create a temporary worktree and clean it up after the check.                   |
| `--clear-cache` | Remove this repository's cached worktrees and exit **without comparing**.      |
| `--trace`       | Print timings to stderr.                                                       |

## Compare two directories

If you already have both trees, prepare their dependencies yourself. Pass paths directly, without `check`:

```sh
npx tenet --base ./previous --head ./current --format json
```

Compare two Worker directories for a single API or two [workspace roots](/tenet/workspaces/) for cross-package calls. If either root declares a workspace, both must be valid workspaces.

For one Worker without a Wrangler config in head, the default check is backward only. Add `--no-callsite-analysis` to check forward contracts without binding information. To run only backward checks against a Git ref, use `npx tenet check origin/main --no-check-forwards`.

Either form accepts `--migrations` to also [check SQLite migrations](/tenet/migrations/).

## Save a release baseline

Before editing, snapshot one Worker's API. After editing, compare the snapshot with the Worker directory or generate a second snapshot:

```sh
npx tenet snapshot --dir ./worker --out ./baseline.d.ts
npx tenet --base ./baseline.d.ts --head ./worker
npx tenet snapshot --dir ./worker --out ./candidate.d.ts
npx tenet --base ./baseline.d.ts --head ./candidate.d.ts
```

Use Tenet-generated files with their snapshot header, not arbitrary TypeScript declarations. Either side can be a snapshot. Tenet converts a directory on the other side to declarations in memory and compares classes and referenced interfaces, type aliases and enums. Check the reported class count: snapshot generation can warn about zero classes and still write a file.

- Without `--out` (or `-o`), Tenet uses the Wrangler Worker name plus `.d.ts`, or `api-snapshot.d.ts`.
- By default, missing parameter annotations and unresolved type references can stop generation. `--allow-untyped` and `--allow-unresolved` respectively permit `unknown`, weakening the baseline. These options apply only to `snapshot`.
- Snapshot comparisons have no caller scan. To also compare forward method contracts, add `--no-callsite-analysis`.

## Use the exit status in CI

Human output is the default. Keep JSON on stdout separate from diagnostics on stderr. Capture the status before processing or archiving the report:

```sh
status=0
npx tenet check origin/main --format json > tenet-report.json || status=$?
exit "$status"
```

| Exit | Meaning                                                | Action                                                            |
| ---- | ------------------------------------------------------ | ----------------------------------------------------------------- |
| 0    | Complete, no findings in scope.                        | Check that the expected workers were covered.                     |
| 1    | Complete, backward or forward incompatibilities found. | Review the API change and [rollout order](/tenet/safe-rollouts/). |
| 2    | Error or incomplete analysis.                          | Fail the check, investigate stderr and retain any partial report. |

With [workspace call-site filtering](/tenet/caller-detection/), Tenet can print confirmed findings **before** exiting 2. An incomplete report takes precedence over exit 1. Other errors can leave no JSON at all. Never infer success from a parseable file or from the backward change count alone.
