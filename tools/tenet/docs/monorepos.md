# Monorepo Support Design Document

## Overview

This document describes the design for adding monorepo support to Tenet, enabling analysis of JavaScript/TypeScript monorepos containing multiple Cloudflare Workers and Durable Objects with cross-package type dependencies.

## Goals

1. **Discover multiple worker packages** by scanning for `wrangler.toml`/`wrangler.json`/`wrangler.jsonc` files
2. **Track cross-package type dependencies** when shared types are used in JSRPC method signatures
3. **Analyze service bindings** between workers to detect breaking changes in worker-to-worker RPC
4. **Auto-include shared packages** that are imported by worker packages
5. **Support wrangler environments** (staging, production, etc.)

## Use Cases

### 1. Multiple Worker Packages

```
monorepo/
├── pnpm-workspace.yaml
├── packages/
│   ├── api-worker/
│   │   ├── wrangler.toml
│   │   └── src/index.ts      # WorkerEntrypoint
│   ├── do-worker/
│   │   ├── wrangler.toml
│   │   └── src/index.ts      # DurableObject
│   └── shared/
│       ├── package.json
│       └── src/types.ts      # Shared types (no wrangler config)
```

### 2. Cross-Package Type Dependencies

```typescript
// packages/shared/src/types.ts
export interface UserData {
  id: string;
  name: string;
  email: string;  // If this is removed, it's a breaking change
}

// packages/api-worker/src/index.ts
import { UserData } from "@myorg/shared";

export class ApiWorker extends WorkerEntrypoint {
  async getUser(id: string): Promise<UserData> { ... }
}
```

If `UserData.email` is removed in `@myorg/shared`, Tenet should detect this as a breaking change in `ApiWorker.getUser()` with attribution to the source package.

### 3. Service Bindings Between Workers

```toml
# packages/api-worker/wrangler.toml
name = "api-worker"
main = "src/index.ts"

[[services]]
binding = "BACKEND"
service = "backend-worker"
```

If `backend-worker` removes or changes a method that `api-worker` calls via `env.BACKEND.method()`, Tenet should detect this as a cross-worker breaking change.

### 4. Wrangler Environments

```toml
# packages/api-worker/wrangler.toml
name = "api-worker"
main = "src/index.ts"

[[services]]
binding = "BACKEND"
service = "backend-worker"

[env.staging]
[[services]]
binding = "BACKEND"
service = "backend-worker-staging"

[env.production]
[[services]]
binding = "BACKEND"
service = "backend-worker-production"
```

Tenet should analyze the correct environment when `--env staging` is specified.

## CLI Interface

### Arguments

```
tenet --base <PATH> --head <PATH> [OPTIONS]

Required:
  --base <PATH>     Base version directory (old/stable version)
  --head <PATH>     Head version directory (new version to check)

Monorepo Options:
  --env <NAME>      Wrangler environment to analyze (e.g., "staging", "production")
                    Required if any worker uses environments
  --packages <LIST> Specific packages to analyze (comma-separated)
                    Default: all packages with wrangler configs

Existing Options:
  --format <FMT>    Output format: "human" (default) or "json"
  --tsconfig <PATH> Path to tsconfig.json
  --tsrs-path <PATH> Path to an external tsrs binary (default: built-in tsrs, in-process)
  --tsrs-timeout <SECS> Timeout for tsrs requests (default: 5)
```

### Usage Examples

```bash
# Single package analysis (existing behavior, unchanged)
tenet --base ./v1/packages/api --head ./v2/packages/api

# Monorepo analysis (auto-detected)
tenet --base ./v1 --head ./v2

# Monorepo with specific environment
tenet --base ./v1 --head ./v2 --env staging

# Analyze specific packages only
tenet --base ./v1 --head ./v2 --packages "@myorg/api,@myorg/worker"

# JSON output for CI
tenet --base ./v1 --head ./v2 --format json
```

### Assert workspace coverage in CI

In workspace mode, every name in `--packages` (or `packages` in `tenet.json`) must appear in the analyzed results. Tenet matches workers by package name even when their directories move. A missing or skipped selection makes the check incomplete (exit 2). A caller can have zero RPC classes. Tenet needs at least one checked class or a detected caller when forward checks are enabled.

Without a filter, Tenet cannot tell if discovery missed a worker. For example, a successful run might have checked only `preview`. Assert the expected package names from `package.json` against the JSON report, not just the total count:

```sh
tenet --base ./v1 --head ./v2 --format json > report.json || exit $?
jq -e '
  INDEX(.packages[]; .package_name) as $packages
  | ($packages.gateway != null)
    and ($packages.api.classes_checked > 0)
    and ($packages.inventory.classes_checked > 0)
' report.json || exit 2
```

Here `gateway` only calls other workers. For `api` and `inventory`, require RPC classes in at least one version. Check `coverage.skipped_packages` for reasons discovered workers were skipped; undiscovered workers won't appear there.

### Incomplete call site coverage

Use `tenet check main --callsites-only` to filter backward changes to those with detected callers. For directory comparisons, set `"callsitesOnly": true` in the head workspace's `tenet.json`. Both require call site analysis.

If Tenet cannot resolve a receiver that could affect the result, it still prints the findings it could verify, then exits **2**. The report lists each unresolved location separately, even if another call to the same method was confirmed. Tenet does not assign an unknown receiver to a binding or count it as an affected call site.

For example, if a deployed caller invokes `Catalog.read()` directly but calls `reserve()` through a factory with missing declarations, removing both methods still reports the confirmed `read()` removal. With `--format json`, the coverage section looks like this:

```json
{
  "coverage": {
    "forward": "callsites",
    "skipped_packages": {},
    "incomplete": true,
    "unresolved_callers": [
      {
        "revision": "base",
        "caller": "gateway",
        "method": "reserve",
        "location": "index.ts:11:33"
      }
    ]
  }
}
```

`base` identifies deployed callers and `head` identifies proposed callers. Locations are relative to the caller package, with one-based line and column numbers. Entries are sorted by revision, caller, method and location; multiple possible bindings or environments do not duplicate a location.

Complete reports omit both `incomplete` and `unresolved_callers`. Do not cache an incomplete report as a complete result. Restore missing declarations and rerun: a complete check exits **1** for incompatibilities or **0** for no findings. Other analysis errors can exit **2** without a report.

## Detection Logic

### Monorepo Auto-Detection

Tenet auto-detects monorepos by checking for:

1. `pnpm-workspace.yaml` - pnpm workspaces
2. `package.json` with `workspaces` field - npm/yarn workspaces

If neither is found in the base/head directories, Tenet falls back to single-directory mode.

### Worker Package Discovery

Worker packages are discovered by scanning for wrangler configuration files:

1. `wrangler.toml`
2. `wrangler.json`
3. `wrangler.jsonc`

Each file is parsed to extract:

- Worker name
- Entry point (`main` field)
- Durable object bindings
- Service bindings
- Environment-specific configurations

### Shared Package Inclusion

Packages without wrangler configs (shared libraries) are automatically included when:

1. They are part of the workspace
2. They are imported by a worker package
3. The imported types are used in JSRPC method signatures (parameters or return types)

## Architecture

### New Modules

| Module             | Purpose                                   |
| ------------------ | ----------------------------------------- |
| `src/workspace.rs` | Workspace detection and package discovery |
| `src/wrangler.rs`  | Parse wrangler configuration files        |
| `src/impact.rs`    | Cross-package type usage tracking         |

### Modified Modules

| Module                   | Changes                                              |
| ------------------------ | ---------------------------------------------------- |
| `src/main.rs`            | Add CLI flags, orchestrate multi-package analysis    |
| `src/module_resolver.rs` | Workspace-aware `@org/package` resolution            |
| `src/resolver.rs`        | Track type origins (which package defines each type) |
| `src/types.rs`           | Add `package_name` to breaking changes               |
| `src/reporter.rs`        | Group output by package, show cross-package impacts  |

## Data Structures

### Workspace Information

```rust
pub struct WorkspaceInfo {
    pub root: PathBuf,
    pub manager: WorkspaceManager,
    pub packages: HashMap<String, WorkspacePackage>,
}

pub enum WorkspaceManager {
    Pnpm,
    Npm,
    Yarn,
}

pub struct WorkspacePackage {
    pub name: String,
    pub path: PathBuf,
    pub entry_point: Option<PathBuf>,
    pub dependencies: HashMap<String, String>,
}
```

### Wrangler Configuration

```rust
pub struct WranglerConfig {
    pub name: String,
    pub main: PathBuf,
    pub default_env: EnvironmentConfig,
    pub environments: HashMap<String, EnvironmentConfig>,
}

pub struct EnvironmentConfig {
    pub effective_name: String,
    pub durable_objects: Option<DurableObjectsConfig>,
    pub services: Vec<ServiceBinding>,
}

pub struct DurableObjectsConfig {
    pub bindings: Vec<DurableObjectBinding>,
}

pub struct DurableObjectBinding {
    pub name: String,
    pub class_name: String,
    pub script_name: Option<String>,
}

pub struct ServiceBinding {
    pub binding: String,
    pub service: String,
    pub entrypoint: Option<String>,
}
```

### Type Origin Tracking

```rust
pub struct TypeOrigin {
    pub package_name: Option<String>,
    pub file_path: String,
    pub type_name: String,
}
```

### Enhanced Breaking Changes

Breaking changes gain an optional `package_name` field for attribution:

```rust
pub enum BreakingChange {
    MethodRemoved {
        class_name: String,
        method_name: String,
        file_path: String,
        package_name: Option<String>,
    },
    ReturnTypeChanged {
        class_name: String,
        method_name: String,
        file_path: String,
        old_type: String,
        new_type: String,
        reason: String,  // Includes source package info
        package_name: Option<String>,
    },
    // ... other variants
}
```

### Monorepo Result

```rust
pub struct MonorepoResult {
    pub packages: Vec<PackageResult>,
    pub service_binding_impacts: Vec<ServiceBindingImpact>,
    pub summary: MonorepoSummary,
}

pub struct PackageResult {
    pub package_name: String,
    pub package_path: String,
    pub breaking_changes: Vec<BreakingChange>,
    pub classes_checked: usize,
}

pub struct ServiceBindingImpact {
    pub caller_package: String,
    pub callee_package: String,
    pub binding_name: String,
    pub breaking_change: BreakingChange,
}

pub struct MonorepoSummary {
    pub packages_analyzed: usize,
    pub environment: Option<String>,
    pub breaking_changes_count: usize,
    pub service_binding_impacts_count: usize,
}
```

## Processing Flow

```
1. Parse CLI Arguments
   └── Extract --base, --head, --env, --packages

2. Detect Workspace (for both base and head)
   ├── Check for pnpm-workspace.yaml
   ├── Check for package.json workspaces
   └── Build package name -> path map

3. Discover Worker Packages
   ├── Find all wrangler.toml/json/jsonc files
   ├── Parse each configuration
   └── Apply environment selection (--env flag)

4. Resolve Shared Dependencies
   ├── For each worker package, scan imports
   ├── Identify workspace package imports (@org/pkg)
   └── Include shared packages used in JSRPC signatures

5. Analyze Each Worker Package
   │
   ├── Create TypeRegistry with workspace context
   │   ├── Configure workspace package resolution
   │   └── Set current package for origin tracking
   │
   ├── First Pass: Collect types
   │   ├── Parse worker package files
   │   ├── Parse imported shared package files
   │   └── Track type origins
   │
   ├── Second Pass: Extract classes
   │   └── Build ClassDefinition with resolved types
   │
   └── Compare base vs head
       └── Generate breaking changes with package attribution

6. Analyze Service Bindings
   ├── For each service binding in worker configs
   ├── Find the target worker package
   ├── Check if target's API has breaking changes
   └── Generate service binding impact records

7. Generate Report
   ├── Group breaking changes by package
   ├── List service binding impacts
   └── Output summary
```

## Environment Handling

### Environment Selection

When `--env <name>` is specified:

1. For each worker config, check if the environment exists
2. If environment exists, use its configuration (service bindings, DO bindings)
3. If environment doesn't exist, fall back to top-level configuration
4. The effective worker name becomes `{name}-{env}` for workers with that environment

### Service Binding Resolution

Service bindings reference workers by name. In environment mode:

```toml
[env.staging]
[[services]]
binding = "BACKEND"
service = "backend-worker-staging"  # References backend-worker's staging env
```

Tenet resolves `backend-worker-staging` to the `backend-worker` package's staging environment.

## Output Format

### Human Format

```
Detected monorepo: pnpm workspace with 5 packages
Analyzing environment: staging
Found 3 worker packages, 2 shared packages

=== @myorg/api (packages/api) ===

ApiWorker (src/index.ts)
  X Method 'getUser' return type changed
    - Was: UserData
    - Now: UserData
    - Reason: Required property 'email' added to UserData (from @myorg/shared)

=== Service Binding Impacts ===

@myorg/api -> @myorg/backend (via BACKEND binding):
  X BackendService.fetchData() was removed
    - @myorg/api may call this method via env.BACKEND.fetchData()

=== Summary ===
3 worker packages analyzed (staging environment)
2 breaking changes found
1 service binding impact
```

### JSON Format

```json
{
  "packages": [
    {
      "package_name": "@myorg/api",
      "package_path": "packages/api",
      "breaking_changes": [
        {
          "type": "ReturnTypeChanged",
          "class_name": "ApiWorker",
          "method_name": "getUser",
          "file_path": "src/index.ts",
          "package_name": "@myorg/api",
          "old_type": "UserData",
          "new_type": "UserData",
          "reason": "Required property 'email' added to UserData (from @myorg/shared)"
        }
      ],
      "classes_checked": 1
    }
  ],
  "service_binding_impacts": [
    {
      "caller_package": "@myorg/api",
      "callee_package": "@myorg/backend",
      "binding_name": "BACKEND",
      "breaking_change": {
        "type": "MethodRemoved",
        "class_name": "BackendService",
        "method_name": "fetchData",
        "file_path": "src/index.ts",
        "package_name": "@myorg/backend"
      }
    }
  ],
  "summary": {
    "packages_analyzed": 3,
    "environment": "staging",
    "breaking_changes_count": 2,
    "service_binding_impacts_count": 1
  }
}
```

## Dependencies

New crate dependencies required:

```toml
[dependencies]
toml = "0.8"           # Parse wrangler.toml
serde_yaml = "0.9"     # Parse pnpm-workspace.yaml
glob = "0.3"           # Expand workspace glob patterns
```

## Implementation Phases

### Phase 1: Wrangler Parsing

- Parse `wrangler.toml` using `toml` crate
- Parse `wrangler.json`/`wrangler.jsonc` using `serde_json`
- Extract: name, main, durable_objects, services, environments

### Phase 2: Workspace Detection

- Detect workspace type (pnpm/npm/yarn)
- Parse workspace configuration files
- Build package name -> path map

### Phase 3: CLI & Orchestration

- Add `--env`, `--packages` flags
- Auto-detect monorepo vs single-directory mode
- Iterate packages and collect results

### Phase 4: Workspace-Aware Resolution

- Modify `ModuleResolver` to accept workspace package map
- Resolve `@org/package` imports to source paths
- Track which packages are actually used

### Phase 5: Type Origin Tracking

- Track which package each type originates from
- Include origin info in breaking change reasons
- Attribute changes to source packages

### Phase 6: Service Binding Analysis

- Parse service bindings from wrangler configs
- Resolve binding targets to worker packages
- Report cross-worker breaking changes

### Phase 7: Enhanced Reporting

- Group output by package
- Add service binding impact section
- Update JSON schema for monorepo results

## Backward Compatibility

The existing single-directory mode remains fully supported:

```bash
# This continues to work exactly as before
tenet --base ./v1/packages/api --head ./v2/packages/api
```

Monorepo mode is auto-detected when workspace configuration files are present in the base/head directories.

## Future Considerations

1. **Parallel package analysis**: Process multiple packages concurrently for large monorepos
2. **Incremental analysis**: Only analyze packages that changed between versions
3. **Dependency graph visualization**: Show which packages depend on which
4. **Custom package patterns**: Support custom glob patterns for package discovery
