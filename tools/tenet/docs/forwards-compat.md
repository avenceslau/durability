# Forwards Compatibility Detection

## Overview

Tenet checks **new caller code (HEAD)** against the **deployed implementation (BASE)**. During a gradual rollout, a deployed service may lack a method entirely or expose a signature that does not meet the new caller's needs.

### Backwards vs Forwards Compatibility

| Type          | Question                                                      | Who Changed?   | Who Breaks?              |
| ------------- | ------------------------------------------------------------- | -------------- | ------------------------ |
| **Backwards** | "Will my impl change break existing callers?"                 | Service (impl) | Existing callers         |
| **Forwards**  | "Will my new caller code work against old service instances?" | Caller         | New caller (on old impl) |

### Use Case: Gradual Rollouts

During a deployment, services are updated incrementally:

```
Timeline:
  t0: All services running v1
  t1: Caller A deployed with v2 (calls service.newMethod())
  t2: Service B still running v1 (doesn't have newMethod())
  t3: Caller A hits Service B v1 → FAILURE
  t4: Service B deployed with v2
  t5: All services running v2 (everything works)
```

Between t1 and t4, new callers may fail when routed to old service instances. Forwards compatibility detection warns about this risk **before deployment**.

## Detection

### How It Works

1. **Caller Detection (HEAD)**: Analyze new caller code to find all RPC call sites
2. **Class Extraction (BASE)**: Extract method signatures from base implementation
3. **Comparison**: Check whether BASE provides the method and accepts the HEAD contract
4. **Report**: Distinguish missing methods from signature changes, using arguments and result reads to narrow the affected sites

### Data Flow

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                              HEAD Version                                    │
│  ┌──────────────────┐         ┌──────────────────────────────────────────┐  │
│  │  CallerDetector  │─────────│ CallerDetectionResult                    │  │
│  │  (per package)   │         │ { call_sites: [                          │  │
│  └──────────────────┘         │   { binding: "BACKEND", method: "foo" }, │  │
│                               │   { binding: "BACKEND", method: "new" }  │──┼──┐
│                               │ ]}                                       │  │  │
│                               └──────────────────────────────────────────┘  │  │
└─────────────────────────────────────────────────────────────────────────────┘  │
                                                                                  │
┌─────────────────────────────────────────────────────────────────────────────┐  │
│                              BASE Version                                    │  │
│  ┌──────────────────┐         ┌──────────────────────────────────────────┐  │  │
│  │  TypeExtractor   │─────────│ ClassDefinition (BACKEND worker)         │  │  │
│  │  (per package)   │         │ { methods: ["foo", "bar", "baz"] }       │──┼──┼──┐
│  └──────────────────┘         └──────────────────────────────────────────┘  │  │  │
└─────────────────────────────────────────────────────────────────────────────┘  │  │
                                                                                  │  │
                           ┌──────────────────────────────────────────────────────┘  │
                           │  Compare: HEAD calls vs BASE methods                    │
                           ▼                                                         │
               ┌───────────────────────────────┐                                     │
               │ analyze_forwards_compat_impacts│◄────────────────────────────────────┘
               │                               │
               │ "new" NOT IN ["foo","bar","baz"]
               │  → ForwardsCompatImpact       │
               └───────────────────────────────┘
                           │
                           ▼
               ┌───────────────────────────────┐
               │       MonorepoResult          │
               │ { forwards_compat_impacts: [  │
               │   { method: "new", ... }      │
               │ ]}                            │
               └───────────────────────────────┘
```

## Implementation

### New Types (`src/types.rs`)

```rust
/// Forwards compatibility breaking change variants.
/// These represent issues where new callers may fail on old implementations
/// during gradual rollouts.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum ForwardsBreakingChange {
    SignatureMismatch {
        method_name: String,
        class_name: String,
        changes: Vec<BreakingChange>,
    },
    /// Caller invokes a method that doesn't exist in the base implementation.
    MethodNotInBase {
        /// The method name being called that doesn't exist in base
        method_name: String,
        /// Class name in the callee where method should exist
        class_name: String,
    },
}

/// Impact of a forwards compatibility issue on a service binding.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ForwardsCompatImpact {
    /// Package that calls the service (caller) - deploying new code
    pub caller_package: String,
    /// Package that provides the service (callee) - may still be running old version
    pub callee_package: String,
    /// Binding name in the caller's wrangler config
    pub binding_name: String,
    /// The forwards compatibility breaking change
    pub breaking_change: ForwardsBreakingChange,
    /// Call sites where this issue manifests
    pub affected_call_sites: Vec<RpcCallSite>,
    /// Environment name where this binding is defined
    pub environment: Option<String>,
}
```

### Analysis Function (`src/impact.rs`)

```rust
/// Analyze forwards compatibility impacts.
///
/// Detects when new callers (HEAD version) call methods that don't exist in the
/// base implementation. This catches issues during gradual rollouts where new
/// caller code may run against old service implementations.
pub fn analyze_forwards_compat_impacts(
    base_workspace: &WorkspaceInfo,
    head_workspace: &WorkspaceInfo,
    base_classes_by_package: &FxHashMap<String, Vec<ClassDefinition>>,
    caller_results: &FxHashMap<String, CallerDetectionResult>,
    env: Option<&str>,
) -> Vec<ForwardsCompatImpact>
```

**Algorithm**:

```
for each caller_package in caller_results:
    for each call_site in caller_package.call_sites:
        binding = call_site.binding_name
        method = call_site.callee_method

        callee_package = resolve_binding_to_package(binding, head_workspace)
        base_impl_classes = base_classes.get(callee_package)

        # For DO bindings, use the specific class_name
        # For service bindings with single class, use that class
        # For service bindings with multiple classes, skip (can't determine target)
        target_class = determine_target_class(binding, base_impl_classes)

        if method NOT IN target_class.methods:
            record ForwardsCompatImpact {
                caller_package,
                callee_package,
                binding,
                breaking_change: MethodNotInBase { method, class_name }
                affected_call_sites: [call_site, ...]
            }
        else if the deployed signature differs from the HEAD contract:
            report SignatureMismatch for sites not shown to be compatible
```

### CLI Usage

Forwards compatibility checking is **enabled by default**. Use `--no-check-forwards` to disable:

```bash
# Default: checks both backwards and forwards compatibility
tenet --base ./v1 --head ./v2

# Disable forwards compat checking
tenet --base ./v1 --head ./v2 --no-check-forwards
```

#### Skip Call Site Analysis

By default, forwards compatibility detection requires analyzing call sites to determine which new methods are actually being called. Use `--no-callsite-analysis` to skip this step and report new methods and incompatible signatures without call-site evidence:

```bash
# Compare method contracts regardless of whether they're called
tenet --base ./v1 --head ./v2 --no-callsite-analysis
```

This is useful for:

- **API surface tracking**: Get notified of any new DO/Entrypoint methods regardless of call sites
- **Performance**: Skip the expensive caller detection scan in large codebases
- **Simpler checks**: When you just want to know what's new, not what's being called

The output format changes slightly - new methods are grouped by class rather than by caller/callee binding:

```
Forwards Compatibility Issues

The base version may not support these methods or signatures.
During gradual rollout, new callers may fail when hitting old service instances.

CatalogService:
  + CatalogService.listProducts() is new in HEAD

Inventory:
  + Inventory.reserveItem() is new in HEAD

7 classes checked, 0 breaking changes, 2 forwards compat issues
```

You can also configure this in `tenet.json`:

```jsonc
{
  "noCallsiteAnalysis": true,
}
```

### Exit Codes

| Code | Meaning                                           |
| ---- | ------------------------------------------------- |
| 0    | No issues detected                                |
| 1    | Breaking changes detected (backwards OR forwards) |
| 2    | Error during analysis                             |

Complete checks exit 1 for either forwards or backwards compatibility issues. [Incomplete call site coverage](./monorepos.md#incomplete-call-site-coverage) takes precedence: Tenet reports confirmed issues and exits 2.

## Output Format

### Human-Readable

```
=== Forwards Compatibility Issues ===

The base version may not support these calls from new code.
During gradual rollout, new callers may fail when hitting old service instances.

api-gateway -> user-service (via USER_SERVICE binding):
  ! Method 'UserWorker.getMetrics()' called but doesn't exist in base implementation
    New callers may fail when running against old user-service instances

    Call sites:
      -> src/routes/admin.ts:45:12 in handleAdmin()
      -> src/routes/dashboard.ts:23:8 in getDashboard() [via variable: userStub]

=== Summary ===
5 packages analyzed
0 breaking changes found
0 service binding impacts
1 forwards compatibility issues
```

### JSON

For each entry in `forwards_compat_impacts`, read `breaking_change.type` first:

| Evidence                                             | Render as                                                                                                                                                         |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MethodNotInBase`                                    | **Missing method.** BASE does not expose `class_name.method_name`. No site reason is needed.                                                                      |
| `SignatureMismatch` and a site has `incompatibility` | **Confirmed mismatch at this site.** The method exists. Show the site's reason next to its file, line and column.                                                 |
| `SignatureMismatch` without a site reason            | **Potential incompatibility.** Show `breaking_change.changes` for review, not a confirmed caller failure. This also applies when `affected_call_sites` is absent. |

Check `affected_call_sites[].incompatibility` separately for each site: one impact can
contain both confirmed and potential sites. For forwards checks, `changes` compares
the contract HEAD expects (`old_type`) with what BASE supplies (`new_type`).

For example, if BASE returns `Promise<void>`, both `const { found: exists } = await stub.lookup()`
and `(await stub.lookup()).found` produce `incompatibility: "deployed method returns void; cannot read 'found'"`.
The key is `found`, not the local name `exists`. Passing the whole result on to another function
leaves the change potential. A bare call, `await stub.lookup();` or `void stub.lookup();`
discards the result, so a return-only change does not flag that site. Missing methods and
incompatible arguments still matter.

Example missing-method impact:

```json
{
  "forwards_compat_impacts": [
    {
      "caller_package": "api-gateway",
      "callee_package": "user-service",
      "binding_name": "USER_SERVICE",
      "breaking_change": {
        "type": "MethodNotInBase",
        "method_name": "getMetrics",
        "class_name": "UserWorker"
      },
      "affected_call_sites": [
        {
          "file_path": "src/routes/admin.ts",
          "caller_function": "handleAdmin",
          "line": 45,
          "column": 12,
          "binding_name": "USER_SERVICE",
          "callee_method": "getMetrics",
          "stub_source": { "type": "DirectEnvAccess" }
        }
      ]
    }
  ],
  "summary": {
    "packages_analyzed": 5,
    "breaking_changes_count": 0,
    "service_binding_impacts_count": 0,
    "forwards_compat_impacts_count": 1
  }
}
```

## Edge Cases

### 1. Package Doesn't Exist in BASE

If the callee package doesn't exist in the base version (new package), skip forwards compat checking for that binding. The entire package is new, so there's no "old implementation" to worry about.

### 2. Multiple Classes in Callee Package (Service Bindings)

For service bindings (`[[services]]`), if the callee package has multiple `DurableObject` or `WorkerEntrypoint` classes, we **skip** forwards compat checking because we can't determine which class the binding targets.

For DO bindings (`[durable_objects]`), the `class_name` field specifies the target class explicitly, so we can check.

### 3. Method Added in HEAD Implementation Too

If a method is both:

- Called by new callers (HEAD)
- Added to the implementation (HEAD)

We **still report** the forwards compat issue. During gradual rollout, the caller may be deployed before the implementation, creating a window where failures can occur.

### 4. Private Methods

Currently, we only track public methods in class definitions. Private methods (`#method` or `private method`) are not exposed via RPC and are not relevant to forwards/backwards compatibility.

## Future Enhancements

### Additional Forwards Compat Checks

While "New Method Called" is the primary and most impactful check, future versions could detect:

| Check                  | Description                                        | Complexity |
| ---------------------- | -------------------------------------------------- | ---------- |
| New Enum Value Passed  | Caller passes value old impl doesn't handle        | Medium     |
| Narrower Type Expected | Caller expects stricter type than old impl returns | High       |

These are lower priority because:

1. They require deeper AST analysis of caller code (argument types, return value usage)
2. They overlap with backwards compat checks (inverse direction)
3. "New Method Called" catches the most common and impactful issue

### Rollout Order Suggestions

A future enhancement could analyze the dependency graph and suggest optimal deployment order:

```
Suggested deployment order:
  1. user-service (no callers depend on new methods)
  2. api-gateway (depends on user-service.getMetrics())
```

## Files Modified

| File              | Changes                                                                       |
| ----------------- | ----------------------------------------------------------------------------- |
| `src/types.rs`    | Add `ForwardsBreakingChange`, `ForwardsCompatImpact`, extend `MonorepoResult` |
| `src/impact.rs`   | Add `analyze_forwards_compat_impacts()` function                              |
| `src/main.rs`     | Wire up analysis, add `--no-check-forwards` flag                              |
| `src/reporter.rs` | Add forwards compat reporting in human/JSON formats                           |

## Testing

### Unit Tests

```rust
#[test]
fn test_forwards_compat_new_method() {
    // BASE: Service with methods [foo, bar]
    // HEAD caller: Calls [foo, bar, newMethod]
    // Expected: Detect newMethod as forwards compat issue
}

#[test]
fn test_forwards_compat_skip_unknown_class() {
    // BASE: Package with multiple classes
    // HEAD caller: Calls via service binding (no class_name)
    // Expected: Skip (can't determine target class)
}

#[test]
fn test_forwards_compat_do_binding_with_class() {
    // BASE: Package with multiple classes including UserDO
    // HEAD caller: Calls via DO binding with class_name: "UserDO"
    // Expected: Check against UserDO specifically
}
```

### Integration Tests

Create test fixtures under `tests/fixtures/forwards-compat/`:

```
tests/fixtures/forwards-compat/
├── base/
│   └── user-service/
│       ├── package.json
│       ├── wrangler.toml
│       └── src/
│           └── index.ts  # class UserWorker { foo(), bar() }
└── head/
    ├── user-service/
    │   └── src/
    │       └── index.ts  # class UserWorker { foo(), bar(), newMethod() }
    └── api-gateway/
        ├── package.json
        ├── wrangler.toml  # [[services]] binding = "USER_SERVICE"
        └── src/
            └── index.ts  # env.USER_SERVICE.newMethod()
```
