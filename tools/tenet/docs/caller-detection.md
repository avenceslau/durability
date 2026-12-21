# Caller Detection Design Document

## Overview

Add a **caller detection** feature that analyzes which functions use service bindings or durable object stubs, and which methods they call. This enhances existing breaking change impact reports by showing exactly **where** in the caller's codebase a breaking change would manifest.

## Motivation

Currently, tenet can detect:

1. Breaking changes in `DurableObject` and `WorkerEntrypoint` classes
2. Which workers have service bindings to other workers (via wrangler config)

However, it cannot tell you:

- **Which functions** in the caller actually use those bindings
- **Which methods** on the stub are being called
- **Where exactly** the breaking change will cause issues

This feature bridges that gap by performing static analysis on call sites.

## Detection Patterns

The following patterns will be detected:

### 1. Direct Environment Access

```typescript
env.BACKEND.getUser(id);
```

### 2. Durable Object Get (Chained)

```typescript
env.USER_DO.get(env.USER_DO.idFromName('test')).updateProfile(data);
```

### 3. Variable Assignment

```typescript
const stub = env.BACKEND;
stub.getUser(id);

// Also handles reassignment
const doNamespace = env.USER_DO;
const stubId = doNamespace.idFromName('test');
const stub = doNamespace.get(stubId);
stub.method();
```

### 4. Proxy/Wrapper Functions

```typescript
// Type-based inference from return type annotation
function withRetry<T extends DurableObjectStub>(stubFn: () => T): T {
  return stubFn();
}

withRetry(() => env.USER_DO.get(id)).getUser(userId);
```

## Data Structures

### New Types (`src/types.rs`)

```rust
/// A detected RPC call site in the codebase
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RpcCallSite {
    /// File where the call occurs
    pub file_path: String,
    /// Function/method name containing the call
    pub caller_function: String,
    /// Line number of the call
    pub line: u32,
    /// Column number of the call
    pub column: u32,
    /// Binding name used (e.g., "BACKEND", "USER_DO")
    pub binding_name: String,
    /// Method being called on the stub
    pub callee_method: String,
    /// How the stub was obtained
    pub stub_source: StubSource,
}

/// How a stub reference was obtained
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum StubSource {
    /// Direct env access: env.BINDING.method()
    DirectEnvAccess,
    /// DO get pattern: env.DO.get(id).method()
    DurableObjectGet,
    /// Via variable assignment: const stub = ...; stub.method()
    Variable { variable_name: String },
    /// Via proxy/wrapper function: getRetrier(() => ...).method()
    Proxy { wrapper_function: String },
}

/// Result of caller detection for a package/directory
#[derive(Debug, Clone, Default)]
pub struct CallerDetectionResult {
    /// All detected RPC call sites
    pub call_sites: Vec<RpcCallSite>,
}
```

### Enhanced Impact Type

```rust
/// Impact of a breaking change on a service binding (enhanced)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServiceBindingImpact {
    /// Package that calls the service (caller)
    pub caller_package: String,
    /// Package that provides the service (callee)
    pub callee_package: String,
    /// Binding name in the caller's wrangler config
    pub binding_name: String,
    /// The underlying breaking change in the callee
    pub breaking_change: BreakingChange,
    /// Call sites in the caller affected by this breaking change
    pub affected_call_sites: Vec<RpcCallSite>,  // NEW
}
```

## Architecture

### New Module: `src/caller_detector.rs`

```rust
pub struct CallerDetector<'a> {
    file_path: String,
    registry: &'a TypeRegistry,

    /// Current function context for caller_function field
    current_function: Option<String>,

    /// Tracked variables that hold stub references
    /// Maps variable name -> (binding_name, stub_source)
    stub_variables: FxHashMap<String, (String, StubSource)>,

    /// Collected call sites
    call_sites: Vec<RpcCallSite>,

    /// Source position helper for line/column
    source_position: SourcePosition,
}

impl<'a> Visit<'a> for CallerDetector<'a> {
    fn visit_function(&mut self, func: &Function<'a>) { ... }
    fn visit_arrow_function_expression(&mut self, arrow: &ArrowFunctionExpression<'a>) { ... }
    fn visit_method_definition(&mut self, method: &MethodDefinition<'a>) { ... }
    fn visit_variable_declarator(&mut self, decl: &VariableDeclarator<'a>) { ... }
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) { ... }
}
```

### Detection Logic

#### Call Expression Analysis

When visiting a `CallExpression`:

1. **Check if callee is a member expression** (e.g., `obj.method()`)
2. **Analyze the object part:**
   - Is it `env.BINDING`? → Direct access
   - Is it a tracked variable? → Variable pattern
   - Is it a call expression ending in `.get()`? → DO get pattern
   - Is it a call to a known proxy function? → Proxy pattern
3. **Extract the method name** from the member expression
4. **Record the call site** with all metadata

#### Variable Tracking

When visiting a `VariableDeclarator`:

1. **Check if RHS resolves to a stub:**
   - `env.BINDING` → Track as direct binding
   - `env.DO.get(...)` → Track as DO stub
   - Another tracked variable → Propagate tracking
   - Call to function returning stub type → Check return type annotation
2. **Store in `stub_variables` map**

#### Proxy Detection (Type-Based)

For call expressions like `wrapper(...).method()`:

1. **Find the wrapper function definition** in the registry
2. **Check its return type annotation:**
   - If it's `DurableObjectStub`, `Stub<T>`, or generic `T extends DurableObjectStub`
   - Treat calls on the result as stub calls
3. **Infer binding from the argument** (e.g., lambda returning `env.DO.get(...)`)

## Integration

### Modified Analysis Flow

```
┌─────────────────────────────────────────────────────────────────┐
│                        parse files                               │
└─────────────────────────────────────────────────────────────────┘
                                │
                ┌───────────────┴───────────────┐
                ▼                               ▼
┌───────────────────────────┐   ┌───────────────────────────────┐
│     TypeExtractor         │   │      CallerDetector           │
│  (existing - classes)     │   │  (NEW - call sites)           │
└───────────────────────────┘   └───────────────────────────────┘
                │                               │
                ▼                               ▼
┌───────────────────────────┐   ┌───────────────────────────────┐
│    ClassDefinition[]      │   │    CallerDetectionResult      │
└───────────────────────────┘   └───────────────────────────────┘
                │                               │
                └───────────────┬───────────────┘
                                ▼
                ┌───────────────────────────────┐
                │       compare_classes()       │
                │    (detect breaking changes)  │
                └───────────────────────────────┘
                                │
                                ▼
                ┌───────────────────────────────┐
                │  analyze_service_binding_     │
                │  impacts() - ENHANCED         │
                │  (correlate with call sites)  │
                └───────────────────────────────┘
                                │
                                ▼
                ┌───────────────────────────────┐
                │   ServiceBindingImpact[]      │
                │   with affected_call_sites    │
                └───────────────────────────────┘
```

### Main.rs Changes

```rust
// In extract_classes_from_directory() or new function:
fn detect_callers_in_directory(
    dir: &PathBuf,
    registry: &TypeRegistry,
) -> Result<CallerDetectionResult>

// In run_single_directory_analysis():
let caller_result = detect_callers_in_directory(&head, &registry)?;
// Attach call sites to breaking changes in output

// In run_monorepo_analysis():
let mut caller_results: HashMap<String, CallerDetectionResult> = HashMap::new();
for worker_pkg in &worker_packages {
    caller_results.insert(
        worker_pkg.name.clone(),
        detect_callers_in_directory(&pkg_path, &registry)?
    );
}
// Pass to analyze_service_binding_impacts()
```

### Impact Analysis Changes (`src/impact.rs`)

```rust
pub fn analyze_service_binding_impacts(
    workspace: &WorkspaceInfo,
    package_results: &[PackageResult],
    caller_results: &HashMap<String, CallerDetectionResult>,  // NEW
    env: Option<&str>,
) -> Vec<ServiceBindingImpact> {
    // ... existing logic ...

    // For each breaking change, find matching call sites
    for change in &callee_result.breaking_changes {
        let method_name = extract_method_name(&change);

        // Find call sites in caller that use this binding + method
        let affected_sites: Vec<RpcCallSite> = caller_detection
            .call_sites
            .iter()
            .filter(|site| {
                site.binding_name == service_binding.binding
                    && site.callee_method == method_name
            })
            .cloned()
            .collect();

        impacts.push(ServiceBindingImpact {
            caller_package: caller_pkg.name.clone(),
            callee_package: callee_name.clone(),
            binding_name: service_binding.binding.clone(),
            breaking_change: change.clone(),
            affected_call_sites: affected_sites,  // NEW
        });
    }
}
```

## Output Format

### Human-Readable

```
Breaking Changes:

  BackendWorker.getUser() - Parameter type changed
    File: packages/backend-worker/src/index.ts
    Parameters: (id: string) -> (id: number)
    Reason: Parameter type was narrowed (breaks existing callers)

    Affected call sites in api-worker:
      → src/handlers/user.ts:42 in handleUserRequest()
      → src/api/routes.ts:128 in getUserRoute()
      → src/utils/retry.ts:56 in fetchWithRetry() [via proxy: withRetry]

Service Binding Impacts: 2 call sites affected
```

### JSON

```json
{
  "service_binding_impacts": [
    {
      "caller_package": "api-worker",
      "callee_package": "backend-worker",
      "binding_name": "BACKEND",
      "breaking_change": {
        "type": "ParameterTypeChanged",
        "class_name": "BackendWorker",
        "method_name": "getUser",
        "param_name": "id",
        "old_type": "string",
        "new_type": "number"
      },
      "affected_call_sites": [
        {
          "file_path": "src/handlers/user.ts",
          "caller_function": "handleUserRequest",
          "line": 42,
          "column": 12,
          "binding_name": "BACKEND",
          "callee_method": "getUser",
          "stub_source": { "type": "DirectEnvAccess" }
        },
        {
          "file_path": "src/utils/retry.ts",
          "caller_function": "fetchWithRetry",
          "line": 56,
          "column": 8,
          "binding_name": "BACKEND",
          "callee_method": "getUser",
          "stub_source": {
            "type": "Proxy",
            "wrapper_function": "withRetry"
          }
        }
      ]
    }
  ]
}
```

## Implementation Steps

| #   | Task                                                                 | Files                                | Priority |
| --- | -------------------------------------------------------------------- | ------------------------------------ | -------- |
| 1   | Add new types (`RpcCallSite`, `StubSource`, `CallerDetectionResult`) | `src/types.rs`                       | P0       |
| 2   | Create `CallerDetector` visitor skeleton                             | `src/caller_detector.rs`             | P0       |
| 3   | Implement direct env access detection                                | `src/caller_detector.rs`             | P0       |
| 4   | Implement DO `.get()` chain detection                                | `src/caller_detector.rs`             | P0       |
| 5   | Implement variable tracking                                          | `src/caller_detector.rs`             | P0       |
| 6   | Implement proxy/wrapper type inference                               | `src/caller_detector.rs`             | P1       |
| 7   | Add `affected_call_sites` to `ServiceBindingImpact`                  | `src/types.rs`                       | P0       |
| 8   | Integrate caller detection into main analysis                        | `src/main.rs`                        | P0       |
| 9   | Update `analyze_service_binding_impacts()`                           | `src/impact.rs`                      | P0       |
| 10  | Update human reporter                                                | `src/reporter.rs`                    | P0       |
| 11  | Update JSON reporter                                                 | `src/reporter.rs`                    | P0       |
| 12  | Add module to lib exports                                            | `src/lib.rs`                         | P0       |
| 13  | Create test fixtures                                                 | `tests/fixtures/caller_detection_*/` | P0       |
| 14  | Add integration tests                                                | `tests/integration.rs`               | P0       |

## Testing Strategy

### Unit Tests (`src/caller_detector.rs`)

Test each detection pattern in isolation:

```rust
#[cfg(test)]
mod tests {
    #[test]
    fn test_direct_env_access() { }

    #[test]
    fn test_do_get_chained() { }

    #[test]
    fn test_variable_assignment() { }

    #[test]
    fn test_variable_reassignment() { }

    #[test]
    fn test_proxy_with_return_type() { }

    #[test]
    fn test_nested_function_call() { }

    #[test]
    fn test_multiple_calls_same_function() { }

    #[test]
    fn test_ignores_non_stub_calls() { }

    #[test]
    fn test_ignores_dynamic_method_access() { }
}
```

### Integration Test Fixtures

| Fixture                        | Purpose                                     |
| ------------------------------ | ------------------------------------------- |
| `caller_detection_basic/`      | Direct env access pattern                   |
| `caller_detection_do_get/`     | Durable object `.get()` chain               |
| `caller_detection_variable/`   | Variable assignment tracking                |
| `caller_detection_proxy/`      | Proxy/wrapper function pattern              |
| `caller_detection_monorepo/`   | Full monorepo with cross-package impact     |
| `caller_detection_no_callers/` | Breaking change with no detected call sites |
| `caller_detection_multiple/`   | Multiple call sites for same method         |

### Edge Cases to Test

| Edge Case                                | Expected Behavior                         |
| ---------------------------------------- | ----------------------------------------- |
| No callers exist                         | Empty `affected_call_sites` array         |
| Multiple bindings to same service        | Detect calls via any binding name         |
| Aliased imports                          | Still detect if type resolves correctly   |
| Dynamic method names `stub[name]()`      | Do NOT detect (not statically analyzable) |
| Calls inside callbacks                   | Detect with correct parent function       |
| Calls in class methods                   | Use class.method as `caller_function`     |
| Arrow function expressions               | Use variable name or `<anonymous>`        |
| Destructured env `{ BACKEND } = env`     | Track destructured binding                |
| Conditional calls `if (x) stub.method()` | Detect regardless of condition            |

### Negative Tests

Verify these are NOT detected as RPC calls:

- Regular method calls on non-stub objects
- KV namespace operations (`env.MY_KV.get()`)
- R2 bucket operations
- Queue operations
- Non-env member expressions

## Performance Considerations

1. **Single-pass visitor**: `CallerDetector` runs as one AST traversal
2. **Lazy correlation**: Call sites collected first, correlated with breaking changes post-hoc
3. **Bounded variable tracking**: Only track variables in current scope, clear on scope exit
4. **No re-parsing**: Reuse parsed AST from `TypeExtractor` pass if possible

## Future Enhancements

- **Cross-file variable tracking**: Track stub passed as function argument
- **Inferred binding from DO class name**: If `UserDO` class is known, infer `USER_DO` binding
- **Call graph visualization**: Generate mermaid/graphviz diagrams
- **IDE integration**: LSP-compatible output for editor diagnostics
