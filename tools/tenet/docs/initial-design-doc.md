# Tenet - TypeScript API Backwards Compatibility Checker

## Overview

**Tenet** is a Rust CLI tool that detects backwards-compatibility breakages in `DurableObject` or `WorkerEntrypoint` classes by comparing TypeScript source code between two directories (representing different versions).

## Design Decisions

| Decision                   | Choice                                                 |
| -------------------------- | ------------------------------------------------------ |
| Cross-file type resolution | Yes - build global type registry across all files      |
| Generic constraint changes | Breaking if constraints narrow                         |
| Method overloads           | Removing an overload is breaking, adding is fine       |
| Inherited methods          | Only methods defined directly in user's class          |
| Import/export handling     | Full support (re-exports, namespace, default)          |
| Method visibility          | Only public methods (not protected, not JS `#private`) |
| Conditional types          | Compare structurally                                   |
| Complex type resolution    | tsrs integration (always enabled)                      |

> **Note**: For complex types like Zod schemas and utility types (`Partial<T>`, `Omit<T, K>`), see [tsrs integration](tsrs-integration.md).

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                          CLI (main.rs)                          │
│  - Parse args (base_dir, head_dir, --json, --format)            │
│  - Orchestrate parsing and comparison                           │
│  - Output results and set exit code                             │
└──────────────────────────┬──────────────────────────────────────┘
                           │
        ┌──────────────────┼──────────────────┐
        ▼                  ▼                  ▼
┌───────────────┐  ┌───────────────┐  ┌───────────────┐
│    Parser     │  │   Visitor     │  │   Differ      │
│               │  │               │  │               │
│ - Parse TS    │  │ - Impl Visit  │  │ - Compare     │
│   files       │  │ - Find DO/WE  │  │   signatures  │
│ - Collect     │  │   classes     │  │ - Detect      │
│   type defs   │  │ - Extract     │  │   breaking    │
│               │  │   methods     │  │   changes     │
└───────────────┘  └───────────────┘  └───────────────┘
        │                  │                  │
        └──────────────────┼──────────────────┘
                           ▼
                 ┌───────────────────┐
                 │     Resolver      │
                 │                   │
                 │ - Import tracking │
                 │ - Type registry   │
                 │ - Cross-file      │
                 │   resolution      │
                 └───────────────────┘
```

## Project Structure

```
src/
├── main.rs              # CLI entry point
├── lib.rs               # Library exports
├── types.rs             # Core data structures
├── parser.rs            # File discovery and oxc parsing
├── visitor.rs           # AST visitor for class/type extraction
├── resolver.rs          # Cross-file type resolution & import tracking
├── differ.rs            # Breaking change detection
├── reporter.rs          # Output formatting (human/JSON)
└── error.rs             # Error types
```

## Core Data Structures

### ResolvedType

Represents a resolved TypeScript type for comparison:

```rust
pub enum ResolvedType {
    // Primitives
    String,
    Number,
    Boolean,
    Null,
    Undefined,
    Void,
    Never,
    Any,
    Unknown,
    BigInt,
    Symbol,

    // Compound types
    Array(Box<ResolvedType>),
    Tuple(Vec<TupleElement>),
    Union(Vec<ResolvedType>),
    Intersection(Vec<ResolvedType>),

    // Object types
    Object(ObjectType),

    // Function types
    Function(FunctionType),

    // References (for named types we couldn't resolve)
    TypeReference {
        name: String,
        type_arguments: Vec<ResolvedType>,
    },

    // Literal types
    StringLiteral(String),
    NumberLiteral(String),
    BooleanLiteral(bool),

    // Promise wrapper
    Promise(Box<ResolvedType>),

    // Conditional types
    Conditional {
        check_type: Box<ResolvedType>,
        extends_type: Box<ResolvedType>,
        true_type: Box<ResolvedType>,
        false_type: Box<ResolvedType>,
    },
}
```

### MethodSignature

```rust
pub struct MethodSignature {
    pub name: String,
    pub is_static: bool,
    pub is_async: bool,
    pub type_parameters: Vec<TypeParameter>,
    pub overloads: Vec<OverloadSignature>,      // Declaration signatures
    pub implementation: Option<FunctionSignature>, // Implementation signature
}

pub struct OverloadSignature {
    pub type_parameters: Vec<TypeParameter>,
    pub parameters: Vec<Parameter>,
    pub return_type: Option<ResolvedType>,
}

pub struct Parameter {
    pub name: String,
    pub type_: Option<ResolvedType>,
    pub optional: bool,
    pub rest: bool,  // ...args
}

pub struct TypeParameter {
    pub name: String,
    pub constraint: Option<ResolvedType>,
    pub default: Option<ResolvedType>,
}
```

### ClassDefinition

```rust
pub struct ClassDefinition {
    pub name: String,
    pub file_path: String,
    pub extends: String,  // "DurableObject" or "WorkerEntrypoint"
    pub methods: Vec<MethodSignature>,
}
```

### BreakingChange

```rust
pub enum BreakingChange {
    MethodRemoved {
        class_name: String,
        method_name: String,
        file_path: String,
    },
    OverloadRemoved {
        class_name: String,
        method_name: String,
        file_path: String,
        signature: String,  // Human-readable signature
    },
    ParameterAdded {
        class_name: String,
        method_name: String,
        file_path: String,
        param_name: String,
        param_index: usize,
    },
    ParameterRemoved {
        class_name: String,
        method_name: String,
        file_path: String,
        param_name: String,
        param_index: usize,
    },
    ParameterTypeChanged {
        class_name: String,
        method_name: String,
        file_path: String,
        param_name: String,
        old_type: ResolvedType,
        new_type: ResolvedType,
        reason: String,
    },
    ReturnTypeChanged {
        class_name: String,
        method_name: String,
        file_path: String,
        old_type: Option<ResolvedType>,
        new_type: Option<ResolvedType>,
        reason: String,
    },
    TypeParameterConstraintChanged {
        class_name: String,
        method_name: String,
        file_path: String,
        type_param_name: String,
        old_constraint: Option<ResolvedType>,
        new_constraint: Option<ResolvedType>,
    },
    MethodBecamePrivate {
        class_name: String,
        method_name: String,
        file_path: String,
    },
}
```

## Breaking Change Detection Rules

### Parameters (Contravariant Position)

| Change                                                   | Breaking? |
| -------------------------------------------------------- | --------- |
| Removing a parameter                                     | Yes       |
| Adding a required parameter                              | Yes       |
| Adding an optional parameter                             | No        |
| Narrowing parameter type (`string \| number` → `string`) | Yes       |
| Widening parameter type (`string` → `string \| number`)  | No        |
| Removing properties from object parameter                | Yes       |
| Adding required properties to object parameter           | Yes       |
| Adding optional properties to object parameter           | No        |

### Return Types (Covariant Position)

| Change                                                | Breaking? |
| ----------------------------------------------------- | --------- |
| Widening return type (`string` → `string \| number`)  | Yes       |
| Narrowing return type (`string \| number` → `string`) | No        |
| Removing properties from returned object              | Yes       |
| Adding properties to returned object                  | No        |
| Changing from concrete type to `void`/`undefined`     | Yes       |

### Method Visibility

| Change                          | Breaking? |
| ------------------------------- | --------- |
| Public → Private/Protected      | Yes       |
| Public → JS Private (`#method`) | Yes       |
| Private → Public                | No        |

### Overloads

| Change                          | Breaking? |
| ------------------------------- | --------- |
| Removing an overload signature  | Yes       |
| Adding a new overload signature | No        |

### Generic Constraints

| Change                                 | Breaking? |
| -------------------------------------- | --------- |
| Adding a constraint where none existed | Yes       |
| Making constraint more restrictive     | Yes       |
| Removing a constraint                  | No        |
| Making constraint less restrictive     | No        |

## Type Compatibility Algorithm

### Covariant Compatibility (Return Types)

New type must be a subtype of old type (can be more specific, not more general):

```rust
fn check_covariant_compatibility(
    old_type: &ResolvedType,
    new_type: &ResolvedType
) -> Option<String> {
    match (old_type, new_type) {
        // Same types are always compatible
        (a, b) if a == b => None,

        // Any/Unknown always compatible
        (ResolvedType::Any, _) | (_, ResolvedType::Any) => None,
        (ResolvedType::Unknown, _) => None,

        // Union: new type valid if it's a subset of old union
        (ResolvedType::Union(old_members), new) => {
            // Check if new is compatible with the union
            ...
        },

        // Object types: new can have more properties, not fewer
        (ResolvedType::Object(old_obj), ResolvedType::Object(new_obj)) => {
            for old_prop in &old_obj.properties {
                match new_obj.properties.iter().find(|p| p.name == old_prop.name) {
                    None if !old_prop.optional => {
                        return Some(format!("Property '{}' removed", old_prop.name));
                    }
                    Some(new_prop) => {
                        // Recursively check property types (covariant)
                        if let Some(reason) = check_covariant_compatibility(
                            &old_prop.type_,
                            &new_prop.type_
                        ) {
                            return Some(format!("Property '{}': {}", old_prop.name, reason));
                        }
                    }
                    _ => {}
                }
            }
            None
        },

        // Promise unwrapping
        (ResolvedType::Promise(old_inner), ResolvedType::Promise(new_inner)) => {
            check_covariant_compatibility(old_inner, new_inner)
        },

        // Arrays are covariant in element type
        (ResolvedType::Array(old_elem), ResolvedType::Array(new_elem)) => {
            check_covariant_compatibility(old_elem, new_elem)
        },

        // Conditional types: structural comparison
        (ResolvedType::Conditional { .. }, ResolvedType::Conditional { .. }) => {
            structural_equality_check(old_type, new_type)
        },

        _ => Some(format!("Type changed from {:?} to {:?}", old_type, new_type)),
    }
}
```

### Contravariant Compatibility (Parameters)

New type must be a supertype of old type (must accept everything old type accepted):

```rust
fn check_contravariant_compatibility(
    old_type: &ResolvedType,
    new_type: &ResolvedType,
) -> Option<String> {
    match (old_type, new_type) {
        (a, b) if a == b => None,

        // Any/Unknown on new side always accepts
        (_, ResolvedType::Any) | (_, ResolvedType::Unknown) => None,

        // Union: new should accept at least all members of old
        (ResolvedType::Union(old_members), ResolvedType::Union(new_members)) => {
            for old_member in old_members {
                if !new_members.iter().any(|nm|
                    check_contravariant_compatibility(old_member, nm).is_none()
                ) {
                    return Some(format!("Union member {:?} no longer accepted", old_member));
                }
            }
            None
        },

        // Object: new can require fewer properties, not more
        (ResolvedType::Object(old_obj), ResolvedType::Object(new_obj)) => {
            for new_prop in &new_obj.properties {
                if !new_prop.optional {
                    match old_obj.properties.iter().find(|p| p.name == new_prop.name) {
                        None => {
                            return Some(format!("New required property '{}' added", new_prop.name));
                        }
                        Some(old_prop) if old_prop.optional => {
                            return Some(format!("Property '{}' became required", new_prop.name));
                        }
                        Some(old_prop) => {
                            if let Some(reason) = check_contravariant_compatibility(
                                &old_prop.type_,
                                &new_prop.type_
                            ) {
                                return Some(format!("Property '{}': {}", new_prop.name, reason));
                            }
                        }
                    }
                }
            }
            None
        },

        _ => Some(format!("Type changed from {:?} to {:?}", old_type, new_type)),
    }
}
```

## Type Resolution Flow

```
1. Parse all .ts files in directory
2. First visitor pass: collect exports & type definitions per file
3. Build import graph (who imports what from where)
4. Resolve type aliases to their definitions (cross-file)
5. Second visitor pass: extract class definitions with resolved types
6. Return map of class name → ClassDefinition
```

### Import Handling

Support for:

- Named imports: `import { Foo } from './bar'`
- Default imports: `import Foo from './bar'`
- Namespace imports: `import * as Types from './types'` → `Types.Foo`
- Re-exports: `export { Foo } from './bar'`
- Export aliases: `export { Foo as Bar } from './bar'`

## CLI Interface

```bash
# Basic usage
tenet --base ./v1 --head ./v2

# JSON output for CI
tenet --base ./v1 --head ./v2 --format json

# Exit codes:
# 0 = No breaking changes
# 1 = Breaking changes detected
# 2 = Error (parse failure, etc.)
```

### Arguments

| Argument   | Required | Description                                   |
| ---------- | -------- | --------------------------------------------- |
| `--base`   | Yes      | Base version directory (old/stable version)   |
| `--head`   | Yes      | Head version directory (new version to check) |
| `--format` | No       | Output format: `human` (default) or `json`    |

## Output Formats

### Human Format

```
Breaking Changes Detected

MyDurableObject (src/do.ts)
  ✗ Method 'processMessage' parameter 'data' type narrowed
    - Was: string | number
    - Now: string
    Callers passing 'number' will no longer work

  ✗ Method 'handleRequest' removed
    Callers of this method will fail

  ✗ Method 'fetch' overload removed
    - Removed: fetch(url: string): Response
    Callers using this signature will fail

MyWorkerEntrypoint (src/worker.ts)
  ✗ Method 'process' return type widened
    - Was: string
    - Now: string | null
    Callers expecting 'string' may receive 'null'

2 classes checked, 4 breaking changes found
```

### JSON Format

```json
{
  "breaking_changes": [
    {
      "type": "ParameterTypeChanged",
      "class_name": "MyDurableObject",
      "file_path": "src/do.ts",
      "method_name": "processMessage",
      "param_name": "data",
      "old_type": "string | number",
      "new_type": "string",
      "reason": "Parameter type narrowed - callers passing 'number' will fail"
    },
    {
      "type": "MethodRemoved",
      "class_name": "MyDurableObject",
      "file_path": "src/do.ts",
      "method_name": "handleRequest"
    },
    {
      "type": "OverloadRemoved",
      "class_name": "MyDurableObject",
      "file_path": "src/do.ts",
      "method_name": "fetch",
      "signature": "fetch(url: string): Response"
    },
    {
      "type": "ReturnTypeChanged",
      "class_name": "MyWorkerEntrypoint",
      "file_path": "src/worker.ts",
      "method_name": "process",
      "old_type": "string",
      "new_type": "string | null",
      "reason": "Return type widened - callers may receive unexpected 'null'"
    }
  ],
  "summary": {
    "classes_checked": 2,
    "breaking_changes_count": 4
  }
}
```

## Dependencies

```toml
[package]
name = "tenet"
version = "0.1.0"
edition = "2021"

[dependencies]
oxc = { version = "0.107", features = ["full"] }
clap = { version = "4", features = ["derive"] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
walkdir = "2"
miette = { version = "7", features = ["fancy"] }
thiserror = "2"
rustc-hash = "2"  # Fast hashmaps for type registry
```

## Implementation Phases

### Phase 1: Project Setup & Core Types

1. Update `Cargo.toml` with dependencies
2. Create `types.rs` with all data structures
3. Create `error.rs` with error types

### Phase 2: Parsing Infrastructure

4. Create `parser.rs` - file discovery and oxc parsing
5. Create `resolver.rs` - import tracking and type registry

### Phase 3: AST Visitor

6. Create `visitor.rs` - extract classes and method signatures

### Phase 4: Breaking Change Detection

7. Create `differ.rs` - comparison logic and breaking change detection

### Phase 5: CLI & Output

8. Create `reporter.rs` - output formatting
9. Create `main.rs` - CLI and orchestration
10. Create `lib.rs` - library exports

### Phase 6: Testing

11. Create test fixtures
12. Write unit tests for type compatibility
13. Write integration tests

## Edge Cases

### Type Alias Indirection

```typescript
type DO = DurableObject;
class MyDO extends DO {} // Should be detected via type resolution
```

### Complex Conditional Types

```typescript
method<T>(input: T): T extends string ? number : boolean;
```

Compared structurally - all parts must match for compatibility.

### Mapped Types

```typescript
type Readonly<T> = { readonly [P in keyof T]: T[P] };
```

Resolved to their final structure when possible.

### Circular Type References

Handled by tracking visited types during resolution to prevent infinite loops.
