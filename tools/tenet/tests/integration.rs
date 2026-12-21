//! Integration tests for tenet - TypeScript API backwards compatibility checker.

use std::path::{Path, PathBuf};

use oxc::allocator::Allocator;
use oxc::ast_visit::Visit;
use tenet::differ::compare_classes;
use tenet::parser::{
    discover_typescript_files, discover_typescript_files_with_ignore, parse_typescript, read_file,
};
use tenet::resolver::TypeRegistry;
use tenet::type_checker::Checker;
use tenet::types::{BreakingChange, ClassDefinition};
use tenet::visitor::TypeExtractor;

/// Helper function to extract classes from a directory.
fn extract_classes(dir: &PathBuf) -> Vec<ClassDefinition> {
    extract_classes_with_tsconfig(dir, None)
}

/// Helper function to extract classes from a directory with optional tsconfig.
fn extract_classes_with_tsconfig(dir: &PathBuf, tsconfig: Option<&Path>) -> Vec<ClassDefinition> {
    let files = discover_typescript_files(dir).expect("Failed to discover files");

    // Always use with_checker for proper node_modules resolution and type inference
    let mut registry = TypeRegistry::with_checker(dir, tsconfig, &Checker::default())
        .expect("Failed to create TypeRegistry");
    let mut all_classes = Vec::new();

    // First pass: collect type definitions
    for file_path in &files {
        let parsed_file = read_file(file_path, dir).expect("Failed to read file");
        let allocator = Allocator::default();
        let parse_result =
            parse_typescript(&parsed_file.source, file_path, &allocator).expect("Failed to parse");
        let mut extractor = TypeExtractor::new(parsed_file.relative_path.clone(), &mut registry);
        extractor.visit_program(&parse_result.program);
    }

    // Second pass: extract classes
    for file_path in &files {
        let parsed_file = read_file(file_path, dir).expect("Failed to read file");
        let allocator = Allocator::default();
        let parse_result =
            parse_typescript(&parsed_file.source, file_path, &allocator).expect("Failed to parse");
        let mut extractor = TypeExtractor::new(parsed_file.relative_path.clone(), &mut registry);
        extractor.visit_program(&parse_result.program);
        all_classes.extend(extractor.classes);
    }

    all_classes
}

/// Helper to run comparison and return breaking changes.
fn compare_fixtures(fixture_name: &str) -> Vec<BreakingChange> {
    compare_fixtures_with_tsconfig(fixture_name, false)
}

/// Helper to run comparison with optional tsconfig support.
fn compare_fixtures_with_tsconfig(fixture_name: &str, use_tsconfig: bool) -> Vec<BreakingChange> {
    let base_dir = PathBuf::from(format!("tests/fixtures/{}/base", fixture_name));
    let head_dir = PathBuf::from(format!("tests/fixtures/{}/head", fixture_name));

    let base_tsconfig = if use_tsconfig {
        let tsconfig_path = base_dir.join("tsconfig.json");
        if tsconfig_path.exists() {
            Some(tsconfig_path)
        } else {
            None
        }
    } else {
        None
    };

    let head_tsconfig = if use_tsconfig {
        let tsconfig_path = head_dir.join("tsconfig.json");
        if tsconfig_path.exists() {
            Some(tsconfig_path)
        } else {
            None
        }
    } else {
        None
    };

    let base_classes = extract_classes_with_tsconfig(&base_dir, base_tsconfig.as_deref());
    let head_classes = extract_classes_with_tsconfig(&head_dir, head_tsconfig.as_deref());

    compare_classes(&base_classes, &head_classes)
}

/// Helper to check if a specific breaking change type exists.
fn has_change_type(changes: &[BreakingChange], check: impl Fn(&BreakingChange) -> bool) -> bool {
    changes.iter().any(check)
}

// ============================================================================
// Test: Method Removed
// ============================================================================

#[test]
fn test_method_removed() {
    let changes = compare_fixtures("method_removed");

    assert!(!changes.is_empty(), "Should detect breaking changes");

    let has_method_removed = has_change_type(
        &changes,
        |c| matches!(c, BreakingChange::MethodRemoved { method_name, .. } if method_name == "handleMessage"),
    );

    assert!(
        has_method_removed,
        "Should detect handleMessage method removal. Changes: {:?}",
        changes
    );
}

// ============================================================================
// Test: Parameter Type Narrowed
// ============================================================================

#[test]
fn test_parameter_type_narrowed() {
    let changes = compare_fixtures("parameter_type_narrowed");

    assert!(!changes.is_empty(), "Should detect breaking changes");

    let has_param_type_changed = has_change_type(&changes, |c| {
        matches!(c, BreakingChange::ParameterTypeChanged { method_name, param_name, .. }
            if method_name == "process" && param_name == "data")
    });

    assert!(
        has_param_type_changed,
        "Should detect parameter type narrowing in process method. Changes: {:?}",
        changes
    );
}

// ============================================================================
// Test: Required Parameter Added
// ============================================================================

#[test]
fn test_parameter_added() {
    let changes = compare_fixtures("parameter_added");

    assert!(!changes.is_empty(), "Should detect breaking changes");

    let has_param_added = has_change_type(&changes, |c| {
        matches!(c, BreakingChange::ParameterAdded { method_name, param_name, .. }
            if method_name == "process" && param_name == "format")
    });

    assert!(
        has_param_added,
        "Should detect new required parameter added. Changes: {:?}",
        changes
    );
}

// ============================================================================
// Test: Parameter Removed
// ============================================================================

#[test]
fn test_parameter_removed() {
    let changes = compare_fixtures("parameter_removed");

    assert!(!changes.is_empty(), "Should detect breaking changes");

    let has_param_removed = has_change_type(&changes, |c| {
        matches!(c, BreakingChange::ParameterRemoved { method_name, .. }
            if method_name == "process")
    });

    assert!(
        has_param_removed,
        "Should detect parameter removal. Changes: {:?}",
        changes
    );
}

// ============================================================================
// Test: Complex Types
// ============================================================================

#[test]
fn test_complex_types() {
    let changes = compare_fixtures("complex_types");

    assert!(
        !changes.is_empty(),
        "Should detect breaking changes in complex types"
    );

    // Check for tuple type change
    let has_tuple_change = has_change_type(&changes, |c| {
        matches!(c, BreakingChange::ReturnTypeChanged { method_name, .. }
            if method_name == "getPair")
    });

    assert!(
        has_tuple_change,
        "Should detect tuple return type change. Changes: {:?}",
        changes
    );

    // Note: intersection type parameter change may or may not be detected
    // depending on how the types are compared. The key test is that
    // we detect at least one breaking change in complex type scenarios.
}

// ============================================================================
// Test: Method Became Private
// ============================================================================

#[test]
fn test_method_became_private() {
    let changes = compare_fixtures("method_became_private");

    assert!(!changes.is_empty(), "Should detect breaking changes");

    // When a method becomes private, it's effectively removed from the public API
    let has_helper_removed = has_change_type(&changes, |c| {
        matches!(c, BreakingChange::MethodRemoved { method_name, .. }
            if method_name == "helperMethod")
    });

    let has_another_helper_removed = has_change_type(&changes, |c| {
        matches!(c, BreakingChange::MethodRemoved { method_name, .. }
            if method_name == "anotherHelper")
    });

    assert!(
        has_helper_removed,
        "Should detect helperMethod becoming private. Changes: {:?}",
        changes
    );

    assert!(
        has_another_helper_removed,
        "Should detect anotherHelper becoming JS private. Changes: {:?}",
        changes
    );
}

// ============================================================================
// Test: No Changes
// ============================================================================

#[test]
fn test_no_changes() {
    let changes = compare_fixtures("no_changes");

    assert!(
        changes.is_empty(),
        "Should not detect any breaking changes when code is identical. Changes: {:?}",
        changes
    );
}

// ============================================================================
// Test: Multiple Classes
// ============================================================================

#[test]
fn test_original_fixtures() {
    // Test the original v1/v2 fixtures
    let base_dir = PathBuf::from("tests/fixtures/v1");
    let head_dir = PathBuf::from("tests/fixtures/v2");

    let base_classes = extract_classes(&base_dir);
    let head_classes = extract_classes(&head_dir);
    let changes = compare_classes(&base_classes, &head_classes);

    assert!(!changes.is_empty(), "Should detect breaking changes");

    // Check for method removed
    let has_handle_request_removed = has_change_type(&changes, |c| {
        matches!(c, BreakingChange::MethodRemoved { method_name, class_name, .. }
            if method_name == "handleRequest" && class_name == "MyDurableObject")
    });

    assert!(
        has_handle_request_removed,
        "Should detect handleRequest removal. Changes: {:?}",
        changes
    );

    // Check for return type widening in WorkerEntrypoint
    let has_return_widened = has_change_type(&changes, |c| {
        matches!(c, BreakingChange::ReturnTypeChanged { method_name, class_name, .. }
            if method_name == "process" && class_name == "MyWorkerEntrypoint")
    });

    assert!(
        has_return_widened,
        "Should detect return type widening in process. Changes: {:?}",
        changes
    );
}

// ============================================================================
// Test: Class Counting
// ============================================================================

#[test]
fn test_class_extraction() {
    let base_dir = PathBuf::from("tests/fixtures/no_changes/base");
    let classes = extract_classes(&base_dir);

    assert_eq!(
        classes.len(),
        2,
        "Should extract 2 classes (MyDurableObject and MyWorkerEntrypoint)"
    );

    let class_names: Vec<&str> = classes.iter().map(|c| c.name.as_str()).collect();
    assert!(class_names.contains(&"MyDurableObject"));
    assert!(class_names.contains(&"MyWorkerEntrypoint"));
}

// ============================================================================
// Test: Method Count
// ============================================================================

#[test]
fn test_method_extraction() {
    let base_dir = PathBuf::from("tests/fixtures/no_changes/base");
    let classes = extract_classes(&base_dir);

    let durable_object = classes
        .iter()
        .find(|c| c.name == "MyDurableObject")
        .unwrap();
    assert_eq!(
        durable_object.methods.len(),
        3,
        "MyDurableObject should have 3 public methods"
    );

    let method_names: Vec<&str> = durable_object
        .methods
        .iter()
        .map(|m| m.name.as_str())
        .collect();
    assert!(method_names.contains(&"fetch"));
    assert!(method_names.contains(&"process"));
    assert!(method_names.contains(&"calculate"));
}

// ============================================================================
// Test: Type Alias Property Removed (NOT breaking for params - widening)
// ============================================================================

#[test]
fn test_type_alias_property_removed_is_not_breaking() {
    // When a required property is removed from a type used in a parameter,
    // it's actually widening - the new type accepts objects that don't have
    // that property. This is NOT breaking.
    let changes = compare_fixtures("type_alias_property_removed");

    assert!(
        changes.is_empty(),
        "Removing a property from parameter type should NOT be breaking (widening). Changes: {:?}",
        changes
    );
}

#[test]
fn test_optional_property_added_is_not_breaking() {
    // When an optional property is added to a type used in a parameter,
    // existing callers are unaffected since they don't need to provide it.
    // This is NOT breaking.
    let changes = compare_fixtures("optional_property_added");

    assert!(
        changes.is_empty(),
        "Adding an optional property to parameter type should NOT be breaking. Changes: {:?}",
        changes
    );
}

// Regression: an optional field reaching an intersection through Pick<> expansion
// must not fall through to a catch-all "type changed" report.

#[test]
fn test_intersection_optional_property_added_is_not_breaking() {
    let changes = compare_fixtures("intersection_optional_property_added");

    assert!(
        changes.is_empty(),
        "Adding an optional property to an intersection type (Pick<X, ...> & {{ ... }}) should NOT be breaking. Changes: {:?}",
        changes
    );
}

// ============================================================================
// Test: Intersection type — new required property added
// Adding a required property to an intersection is NOT breaking for return types
// (callers get more data) but IS breaking for parameter types (callers must provide it).
// ============================================================================

#[test]
fn test_intersection_required_property_added() {
    let changes = compare_fixtures("intersection_required_property_added");

    // getInfo return type: adding required prop to return is NOT breaking
    let has_return_change = has_change_type(
        &changes,
        |c| matches!(c, BreakingChange::ReturnTypeChanged { method_name, .. } if method_name == "getInfo"),
    );
    assert!(
        !has_return_change,
        "Adding a required property to a return type intersection should NOT be breaking. Changes: {:?}",
        changes
    );

    // setInfo parameter type: adding required prop to param IS breaking
    let has_param_change = has_change_type(
        &changes,
        |c| matches!(c, BreakingChange::ParameterTypeChanged { method_name, .. } if method_name == "setInfo"),
    );
    assert!(
        has_param_change,
        "Adding a required property to a parameter type intersection SHOULD be breaking. Changes: {:?}",
        changes
    );
}

// ============================================================================
// Test: Intersection type — required property removed
// Removing a required property from an intersection IS breaking for return types
// (callers lose access) but NOT breaking for parameter types (callers can still pass it).
// ============================================================================

#[test]
fn test_intersection_property_removed() {
    let changes = compare_fixtures("intersection_property_removed");

    // getInfo return type: removing required prop IS breaking
    let has_return_change = has_change_type(
        &changes,
        |c| matches!(c, BreakingChange::ReturnTypeChanged { method_name, .. } if method_name == "getInfo"),
    );
    assert!(
        has_return_change,
        "Removing a required property from a return type intersection SHOULD be breaking. Changes: {:?}",
        changes
    );

    // setInfo parameter type: removing required prop is NOT breaking
    let has_param_change = has_change_type(
        &changes,
        |c| matches!(c, BreakingChange::ParameterTypeChanged { method_name, .. } if method_name == "setInfo"),
    );
    assert!(
        !has_param_change,
        "Removing a required property from a parameter type intersection should NOT be breaking. Changes: {:?}",
        changes
    );
}

// ============================================================================
// Test: Intersection type — property type changed
// Changing a property type within an intersection is breaking for both
// return types and parameter types.
// ============================================================================

#[test]
fn test_intersection_property_type_changed() {
    let changes = compare_fixtures("intersection_property_type_changed");

    let has_return_change = has_change_type(
        &changes,
        |c| matches!(c, BreakingChange::ReturnTypeChanged { method_name, .. } if method_name == "getInfo"),
    );
    assert!(
        has_return_change,
        "Changing a property type in a return type intersection SHOULD be breaking. Changes: {:?}",
        changes
    );

    let has_param_change = has_change_type(
        &changes,
        |c| matches!(c, BreakingChange::ParameterTypeChanged { method_name, .. } if method_name == "setInfo"),
    );
    assert!(
        has_param_change,
        "Changing a property type in a parameter type intersection SHOULD be breaking. Changes: {:?}",
        changes
    );
}

// ============================================================================
// Test: Intersection type — new member added with only optional properties
// Adding a new intersection member that only has optional properties should
// NOT be breaking for either return types or parameter types.
// ============================================================================

#[test]
fn test_intersection_member_added_optional_only() {
    let changes = compare_fixtures("intersection_member_added");

    assert!(
        changes.is_empty(),
        "Adding an intersection member with only optional properties should NOT be breaking. Changes: {:?}",
        changes
    );
}

// ============================================================================
// Test: Intersection type — unresolvable member (e.g., Record<string, unknown>)
// When an intersection contains a member that can't be flattened to an object
// (like Record<string, unknown>), the pairwise fallback should handle it.
// Adding an optional property to the object part should NOT be breaking.
// ============================================================================

#[test]
fn test_intersection_unresolvable_member() {
    let changes = compare_fixtures("intersection_unresolvable_member");

    assert!(
        changes.is_empty(),
        "Adding an optional property to an intersection with an unresolvable member should NOT be breaking. Changes: {:?}",
        changes
    );
}

// ============================================================================
// Test: Nested Type Aliases (aliases referencing other aliases)
// ============================================================================

#[test]
fn test_nested_type_aliases() {
    let changes = compare_fixtures("nested_type_aliases");

    assert!(
        !changes.is_empty(),
        "Should detect breaking changes in nested type alias chain"
    );

    // The configure method uses FinalConfig which chains:
    // FinalConfig -> ExtendedConfig -> BaseConfig
    // BaseConfig had a required 'version' property added
    let has_configure_change = has_change_type(&changes, |c| {
        matches!(c, BreakingChange::ParameterTypeChanged { method_name, param_name, .. }
            if method_name == "configure" && param_name == "config")
    });

    assert!(
        has_configure_change,
        "Should detect parameter type change in configure method due to chained alias. Changes: {:?}",
        changes
    );

    // The processComposite method uses CompositeType which contains FinalConfig
    let has_composite_change = has_change_type(&changes, |c| {
        matches!(c, BreakingChange::ParameterTypeChanged { method_name, param_name, .. }
            if method_name == "processComposite" && param_name == "data")
    });

    assert!(
        has_composite_change,
        "Should detect parameter type change in processComposite method. Changes: {:?}",
        changes
    );
}

// ============================================================================
// Test: Nested Interfaces (interfaces extending other interfaces)
// ============================================================================

#[test]
fn test_nested_interfaces() {
    let changes = compare_fixtures("nested_interfaces");

    // For parameter types, adding a required property to a base interface IS breaking
    // The updateUser, processContainer, processWrapper, processRecord methods should all be affected

    // updateUser uses User which extends BaseEntity (BaseEntity now has required 'version')
    let has_update_user_change = has_change_type(&changes, |c| {
        matches!(c, BreakingChange::ParameterTypeChanged { method_name, param_name, .. }
            if method_name == "updateUser" && param_name == "user")
    });

    assert!(
        has_update_user_change,
        "Should detect parameter type change in updateUser due to BaseEntity change. Changes: {:?}",
        changes
    );

    // processContainer uses UserContainer which has a User property
    let has_container_change = has_change_type(&changes, |c| {
        matches!(c, BreakingChange::ParameterTypeChanged { method_name, param_name, .. }
            if method_name == "processContainer" && param_name == "container")
    });

    assert!(
        has_container_change,
        "Should detect parameter type change in processContainer. Changes: {:?}",
        changes
    );

    // processRecord uses UserRecord which is a type alias for User
    let has_record_change = has_change_type(&changes, |c| {
        matches!(c, BreakingChange::ParameterTypeChanged { method_name, param_name, .. }
            if method_name == "processRecord" && param_name == "record")
    });

    assert!(
        has_record_change,
        "Should detect parameter type change in processRecord (type alias -> interface). Changes: {:?}",
        changes
    );
}

// ============================================================================
// Test: Multi-file type imports
// ============================================================================

#[test]
fn test_multi_file_types() {
    let changes = compare_fixtures("multi_file_types");

    // updateUser uses User imported from types.ts
    // User extends BaseEntity which now has required 'version' property
    let has_update_user_change = has_change_type(&changes, |c| {
        matches!(c, BreakingChange::ParameterTypeChanged { method_name, param_name, .. }
            if method_name == "updateUser" && param_name == "user")
    });

    assert!(
        has_update_user_change,
        "Should detect parameter type change in updateUser from imported type. Changes: {:?}",
        changes
    );

    // configure uses AppConfig imported from types.ts
    // AppConfig extends Config which now has required 'region' property
    let has_configure_change = has_change_type(&changes, |c| {
        matches!(c, BreakingChange::ParameterTypeChanged { method_name, param_name, .. }
            if method_name == "configure" && param_name == "config")
    });

    assert!(
        has_configure_change,
        "Should detect parameter type change in configure from imported chained type. Changes: {:?}",
        changes
    );
}

#[test]
fn test_multi_file_reexports() {
    let changes = compare_fixtures("multi_file_reexports");

    // createUser uses User which is re-exported from index.ts
    // User extends Entity (from core-types.ts) which now has required 'version' property
    let has_create_user_change = has_change_type(&changes, |c| {
        matches!(c, BreakingChange::ParameterTypeChanged { method_name, param_name, .. }
            if method_name == "createUser" && param_name == "user")
    });

    assert!(
        has_create_user_change,
        "Should detect parameter type change in createUser from re-exported type. Changes: {:?}",
        changes
    );

    // createPost uses Post which is also re-exported and extends Entity
    let has_create_post_change = has_change_type(&changes, |c| {
        matches!(c, BreakingChange::ParameterTypeChanged { method_name, param_name, .. }
            if method_name == "createPost" && param_name == "post")
    });

    assert!(
        has_create_post_change,
        "Should detect parameter type change in createPost from re-exported type. Changes: {:?}",
        changes
    );
}

// ============================================================================
// Test: Type Alias Property Added (BREAKING for params - narrowing)
// ============================================================================

#[test]
fn test_type_alias_property_added_is_breaking() {
    // When a required property is added to a type used in a parameter,
    // it's narrowing - the new type requires objects that have that property.
    // This IS breaking because existing callers won't be providing it.
    let changes = compare_fixtures("type_alias_property_added");

    assert!(
        !changes.is_empty(),
        "Adding a required property to parameter type SHOULD be breaking"
    );

    let change = changes.iter().find_map(|change| match change {
        BreakingChange::ParameterTypeChanged {
            param_name,
            old_type,
            new_type,
            reason,
            ..
        } if param_name == "task" => Some((old_type, new_type, reason)),
        _ => None,
    });

    assert_eq!(
        change.map(|(old_type, new_type, reason)| (
            old_type.as_str(),
            new_type.as_str(),
            reason.as_str()
        )),
        Some((
            "Task",
            "Task",
            "Type 'Task': New required property 'new_required' added to parameter"
        ))
    );
}

#[test]
fn test_type_rename_with_same_structure_is_allowed() {
    let changes = compare_fixtures("type_renamed");

    assert!(
        changes.iter().all(|change| !matches!(
            change.method_name(),
            Some("renameOnly" | "renameOnlyInUnion")
        )),
        "Renaming a structurally identical type should not produce a breaking change: {:?}",
        changes
    );
}

#[test]
fn test_type_rename_with_added_field_reports_both_changes() {
    let changes = compare_fixtures("type_renamed");

    let changed_type = changes.iter().find_map(|change| match change {
        BreakingChange::ParameterTypeChanged {
            method_name,
            old_type,
            new_type,
            reason,
            ..
        } if method_name == "renameAndAdd" => {
            Some((old_type.as_str(), new_type.as_str(), reason.as_str()))
        }
        _ => None,
    });
    assert_eq!(
        changed_type,
        Some((
            "OriginalChangedMessage",
            "RenamedChangedMessage",
            "Type changed from 'OriginalChangedMessage' to 'RenamedChangedMessage': New required property 'sequence' added to parameter",
        ))
    );
    let changed_union_type = changes.iter().find_map(|change| match change {
        BreakingChange::ParameterTypeChanged {
            method_name,
            old_type,
            new_type,
            reason,
            ..
        } if method_name == "renameAndAddInUnion" => {
            Some((old_type.as_str(), new_type.as_str(), reason.as_str()))
        }
        _ => None,
    });
    assert_eq!(
        changed_union_type,
        Some((
            "OriginalChangedMessage | string[]",
            "RenamedChangedMessage | string[]",
            "Type changed from 'OriginalChangedMessage' to 'RenamedChangedMessage': New required property 'sequence' added to parameter",
        ))
    );
    assert_eq!(changes.len(), 2);
}

#[test]
fn test_union_member_structural_changes_report_reasons() {
    let changes = compare_fixtures("union_member_structural_change");

    let parameter_change = changes.iter().find_map(|change| match change {
        BreakingChange::ParameterTypeChanged {
            method_name,
            old_type,
            new_type,
            reason,
            ..
        } if method_name == "notify" => {
            Some((old_type.as_str(), new_type.as_str(), reason.as_str()))
        }
        _ => None,
    });
    assert_eq!(
        parameter_change,
        Some((
            "FeedNotification | FeedEvent[]",
            "FeedNotification | FeedEvent[]",
            "Type 'FeedNotification': New required property 'sequence' added to parameter",
        ))
    );

    let return_change = changes.iter().find_map(|change| match change {
        BreakingChange::ReturnTypeChanged {
            old_type,
            new_type,
            reason,
            ..
        } => Some((old_type.as_str(), new_type.as_str(), reason.as_str())),
        _ => None,
    });
    assert_eq!(
        return_change,
        Some((
            "Promise<FeedHistory | undefined>",
            "Promise<FeedHistory | undefined>",
            "Type 'FeedHistory': Required property `sequence` removed",
        ))
    );

    assert!(
        changes
            .iter()
            .all(|change| change.method_name() != Some("notifyOptional")),
        "Adding optional property 'sequence' should not produce a breaking change: {:?}",
        changes
    );
}

// ============================================================================
// Test: Non-Breaking Changes (should NOT be flagged)
// ============================================================================

mod non_breaking {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

    fn setup_fixture(base_content: &str, head_content: &str) -> (PathBuf, PathBuf) {
        let counter = TEST_COUNTER.fetch_add(1, Ordering::SeqCst);
        let temp_dir =
            std::env::temp_dir().join(format!("tenet_test_{}_{}", std::process::id(), counter));
        let base_dir = temp_dir.join("base");
        let head_dir = temp_dir.join("head");

        fs::create_dir_all(&base_dir).unwrap();
        fs::create_dir_all(&head_dir).unwrap();

        // Add import from cloudflare:workers for proper source validation
        let import_line =
            "import { DurableObject, WorkerEntrypoint } from \"cloudflare:workers\";\n";
        let base_with_import = format!("{}{}", import_line, base_content);
        let head_with_import = format!("{}{}", import_line, head_content);

        fs::write(base_dir.join("worker.ts"), base_with_import).unwrap();
        fs::write(head_dir.join("worker.ts"), head_with_import).unwrap();

        (base_dir, head_dir)
    }

    fn cleanup(dir: &PathBuf) {
        let _ = fs::remove_dir_all(dir.parent().unwrap());
    }

    #[test]
    fn test_adding_optional_parameter_is_not_breaking() {
        let (base_dir, head_dir) = setup_fixture(
            "export class MyDurableObject extends DurableObject {\n  async process(data: string): Promise<string> {\n    return data;\n  }\n}\n",
            "export class MyDurableObject extends DurableObject {\n  async process(data: string, format?: string): Promise<string> {\n    return format ? data.toUpperCase() : data;\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            changes.is_empty(),
            "Adding optional parameter should NOT be breaking. Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_widening_parameter_type_is_not_breaking() {
        let (base_dir, head_dir) = setup_fixture(
            "export class MyDurableObject extends DurableObject {\n  async process(data: string): Promise<string> {\n    return data;\n  }\n}\n",
            "export class MyDurableObject extends DurableObject {\n  async process(data: string | number): Promise<string> {\n    return String(data);\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            changes.is_empty(),
            "Widening parameter type should NOT be breaking. Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_narrowing_return_type_is_not_breaking() {
        let (base_dir, head_dir) = setup_fixture(
            "export class MyDurableObject extends DurableObject {\n  async getData(): Promise<string | null> {\n    return null;\n  }\n}\n",
            "export class MyDurableObject extends DurableObject {\n  async getData(): Promise<string> {\n    return \"data\";\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            changes.is_empty(),
            "Narrowing return type should NOT be breaking. Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_adding_new_method_is_not_breaking() {
        let (base_dir, head_dir) = setup_fixture(
            "export class MyDurableObject extends DurableObject {\n  async fetch(request: Request): Promise<Response> {\n    return new Response(\"OK\");\n  }\n}\n",
            "export class MyDurableObject extends DurableObject {\n  async fetch(request: Request): Promise<Response> {\n    return new Response(\"OK\");\n  }\n  async newMethod(data: string): Promise<string> {\n    return data;\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            changes.is_empty(),
            "Adding new method should NOT be breaking. Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_removing_type_constraint_is_not_breaking() {
        let (base_dir, head_dir) = setup_fixture(
            "export class MyDurableObject extends DurableObject {\n  async transform<T extends string>(input: T): Promise<T> {\n    return input;\n  }\n}\n",
            "export class MyDurableObject extends DurableObject {\n  async transform<T>(input: T): Promise<T> {\n    return input;\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            changes.is_empty(),
            "Removing type constraint should NOT be breaking. Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_type_alias_removing_optional_property_is_not_breaking() {
        let (base_dir, head_dir) = setup_fixture(
            "type Config = { id: string; optional?: boolean; };\nexport class MyDurableObject extends DurableObject {\n  async configure(config: Config): Promise<void> {\n  }\n}\n",
            "type Config = { id: string; };\nexport class MyDurableObject extends DurableObject {\n  async configure(config: Config): Promise<void> {\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            changes.is_empty(),
            "Removing optional property from type alias should NOT be breaking. Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_interface_removing_property_is_not_breaking() {
        let (base_dir, head_dir) = setup_fixture(
            "interface Task { id: string; extra: number; }\nexport class MyDurableObject extends DurableObject {\n  async process(task: Task): Promise<void> {\n  }\n}\n",
            "interface Task { id: string; }\nexport class MyDurableObject extends DurableObject {\n  async process(task: Task): Promise<void> {\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            changes.is_empty(),
            "Removing property from interface used as parameter should NOT be breaking. Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_chained_type_alias_removing_property_is_not_breaking() {
        // Removing a property from a chained type alias used as parameter is widening (not breaking)
        let (base_dir, head_dir) = setup_fixture(
            "type Base = { id: string; extra: number; };\ntype Alias = Base;\nexport class MyDurableObject extends DurableObject {\n  async process(data: Alias): Promise<void> {\n  }\n}\n",
            "type Base = { id: string; };\ntype Alias = Base;\nexport class MyDurableObject extends DurableObject {\n  async process(data: Alias): Promise<void> {\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            changes.is_empty(),
            "Removing property from chained type alias used as parameter should NOT be breaking (widening). Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_chained_type_alias_adding_optional_property_is_not_breaking() {
        // Adding an optional property to a chained type alias used as parameter is not breaking
        let (base_dir, head_dir) = setup_fixture(
            "type Base = { id: string; };\ntype Alias = Base;\nexport class MyDurableObject extends DurableObject {\n  async process(data: Alias): Promise<void> {\n  }\n}\n",
            "type Base = { id: string; optional?: boolean; };\ntype Alias = Base;\nexport class MyDurableObject extends DurableObject {\n  async process(data: Alias): Promise<void> {\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            changes.is_empty(),
            "Adding optional property to chained type alias should NOT be breaking. Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_interface_extends_removing_property_is_not_breaking() {
        // Removing a property from a base interface used in parameter is widening (not breaking)
        let (base_dir, head_dir) = setup_fixture(
            "interface Base { id: string; extra: number; }\ninterface Extended extends Base { name: string; }\nexport class MyDurableObject extends DurableObject {\n  async process(data: Extended): Promise<void> {\n  }\n}\n",
            "interface Base { id: string; }\ninterface Extended extends Base { name: string; }\nexport class MyDurableObject extends DurableObject {\n  async process(data: Extended): Promise<void> {\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            changes.is_empty(),
            "Removing property from extended interface used as parameter should NOT be breaking (widening). Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_interface_extends_adding_optional_property_is_not_breaking() {
        // Adding an optional property to a base interface is not breaking
        let (base_dir, head_dir) = setup_fixture(
            "interface Base { id: string; }\ninterface Extended extends Base { name: string; }\nexport class MyDurableObject extends DurableObject {\n  async process(data: Extended): Promise<void> {\n  }\n}\n",
            "interface Base { id: string; optional?: boolean; }\ninterface Extended extends Base { name: string; }\nexport class MyDurableObject extends DurableObject {\n  async process(data: Extended): Promise<void> {\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            changes.is_empty(),
            "Adding optional property to base interface should NOT be breaking. Changes: {:?}",
            changes
        );
    }
}

// ============================================================================
// Test: Breaking Changes with Type Aliases (should be flagged)
// ============================================================================

mod breaking_type_aliases {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(1000);

    fn setup_fixture(base_content: &str, head_content: &str) -> (PathBuf, PathBuf) {
        let counter = TEST_COUNTER.fetch_add(1, Ordering::SeqCst);
        let temp_dir =
            std::env::temp_dir().join(format!("tenet_test_{}_{}", std::process::id(), counter));
        let base_dir = temp_dir.join("base");
        let head_dir = temp_dir.join("head");

        fs::create_dir_all(&base_dir).unwrap();
        fs::create_dir_all(&head_dir).unwrap();

        // Add import from cloudflare:workers for proper source validation
        let import_line =
            "import { DurableObject, WorkerEntrypoint } from \"cloudflare:workers\";\n";
        let base_with_import = format!("{}{}", import_line, base_content);
        let head_with_import = format!("{}{}", import_line, head_content);

        fs::write(base_dir.join("worker.ts"), base_with_import).unwrap();
        fs::write(head_dir.join("worker.ts"), head_with_import).unwrap();

        (base_dir, head_dir)
    }

    fn cleanup(dir: &PathBuf) {
        let _ = fs::remove_dir_all(dir.parent().unwrap());
    }

    #[test]
    fn test_type_alias_adding_required_property_is_breaking() {
        let (base_dir, head_dir) = setup_fixture(
            "type Config = { id: string; };\nexport class MyDurableObject extends DurableObject {\n  async configure(config: Config): Promise<void> {\n  }\n}\n",
            "type Config = { id: string; required: boolean; };\nexport class MyDurableObject extends DurableObject {\n  async configure(config: Config): Promise<void> {\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            !changes.is_empty(),
            "Adding required property to type alias SHOULD be breaking"
        );
    }

    #[test]
    fn test_interface_adding_required_property_is_breaking() {
        let (base_dir, head_dir) = setup_fixture(
            "interface Task { id: string; }\nexport class MyDurableObject extends DurableObject {\n  async process(task: Task): Promise<void> {\n  }\n}\n",
            "interface Task { id: string; required: boolean; }\nexport class MyDurableObject extends DurableObject {\n  async process(task: Task): Promise<void> {\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            !changes.is_empty(),
            "Adding required property to interface SHOULD be breaking"
        );
    }

    #[test]
    fn test_nested_type_alias_in_promise_is_resolved() {
        // For return types (covariant), ADDING properties is narrowing (more specific) = NOT breaking
        // But REMOVING properties is widening = IS breaking
        let (base_dir, head_dir) = setup_fixture(
            "type Result = { value: string; extra: number; };\nexport class MyDurableObject extends DurableObject {\n  async getData(): Promise<Result> {\n    return { value: 'test', extra: 1 };\n  }\n}\n",
            "type Result = { value: string; };\nexport class MyDurableObject extends DurableObject {\n  async getData(): Promise<Result> {\n    return { value: 'test' };\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        // For return types (covariant), removing a property is widening which IS breaking
        // because callers may depend on that property being present
        assert!(
            !changes.is_empty(),
            "Removing property from return type SHOULD be breaking (widening). Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_type_alias_in_array_is_resolved() {
        let (base_dir, head_dir) = setup_fixture(
            "type Item = { id: string; };\nexport class MyDurableObject extends DurableObject {\n  async processItems(items: Item[]): Promise<void> {\n  }\n}\n",
            "type Item = { id: string; required: boolean; };\nexport class MyDurableObject extends DurableObject {\n  async processItems(items: Item[]): Promise<void> {\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            !changes.is_empty(),
            "Adding required property to type alias used in array parameter SHOULD be breaking"
        );
    }

    #[test]
    fn test_property_type_changed_in_type_alias() {
        let (base_dir, head_dir) = setup_fixture(
            "type Config = { value: string | number; };\nexport class MyDurableObject extends DurableObject {\n  async configure(config: Config): Promise<void> {\n  }\n}\n",
            "type Config = { value: string; };\nexport class MyDurableObject extends DurableObject {\n  async configure(config: Config): Promise<void> {\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            !changes.is_empty(),
            "Narrowing property type in type alias SHOULD be breaking"
        );
    }

    #[test]
    fn test_chained_type_alias_simple() {
        // Test simple chain: type A = B; type B = { ... }
        let (base_dir, head_dir) = setup_fixture(
            "type BaseType = { id: string; };\ntype AliasType = BaseType;\nexport class MyDurableObject extends DurableObject {\n  async process(data: AliasType): Promise<void> {\n  }\n}\n",
            "type BaseType = { id: string; required: boolean; };\ntype AliasType = BaseType;\nexport class MyDurableObject extends DurableObject {\n  async process(data: AliasType): Promise<void> {\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            !changes.is_empty(),
            "Adding required property to base type in alias chain SHOULD be breaking. Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_deeply_chained_type_alias() {
        // Test deep chain: type A = B; type B = C; type C = { ... }
        let (base_dir, head_dir) = setup_fixture(
            "type Level3 = { value: string; };\ntype Level2 = Level3;\ntype Level1 = Level2;\nexport class MyDurableObject extends DurableObject {\n  async process(data: Level1): Promise<void> {\n  }\n}\n",
            "type Level3 = { value: string; extra: number; };\ntype Level2 = Level3;\ntype Level1 = Level2;\nexport class MyDurableObject extends DurableObject {\n  async process(data: Level1): Promise<void> {\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            !changes.is_empty(),
            "Adding required property to deeply nested type alias SHOULD be breaking. Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_type_alias_with_intersection_chain() {
        // Test type alias chain with intersection: type A = B & { extra }; type B = { base }
        let (base_dir, head_dir) = setup_fixture(
            "type Base = { id: string; };\ntype Extended = Base & { enabled: boolean; };\nexport class MyDurableObject extends DurableObject {\n  async process(data: Extended): Promise<void> {\n  }\n}\n",
            "type Base = { id: string; version: number; };\ntype Extended = Base & { enabled: boolean; };\nexport class MyDurableObject extends DurableObject {\n  async process(data: Extended): Promise<void> {\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            !changes.is_empty(),
            "Adding required property to base type in intersection chain SHOULD be breaking. Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_interface_extends_interface() {
        // Test interface extending another interface
        let (base_dir, head_dir) = setup_fixture(
            "interface Base { id: string; }\ninterface Extended extends Base { name: string; }\nexport class MyDurableObject extends DurableObject {\n  async process(data: Extended): Promise<void> {\n  }\n}\n",
            "interface Base { id: string; version: number; }\ninterface Extended extends Base { name: string; }\nexport class MyDurableObject extends DurableObject {\n  async process(data: Extended): Promise<void> {\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            !changes.is_empty(),
            "Adding required property to base interface SHOULD be breaking. Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_interface_extends_multiple_interfaces() {
        // Test interface extending multiple interfaces
        let (base_dir, head_dir) = setup_fixture(
            "interface A { a: string; }\ninterface B { b: string; }\ninterface C extends A, B { c: string; }\nexport class MyDurableObject extends DurableObject {\n  async process(data: C): Promise<void> {\n  }\n}\n",
            "interface A { a: string; extra: number; }\ninterface B { b: string; }\ninterface C extends A, B { c: string; }\nexport class MyDurableObject extends DurableObject {\n  async process(data: C): Promise<void> {\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            !changes.is_empty(),
            "Adding required property to one of multiple extended interfaces SHOULD be breaking. Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_type_alias_referencing_interface() {
        // Test type alias that references an interface
        let (base_dir, head_dir) = setup_fixture(
            "interface User { name: string; }\ntype UserAlias = User;\nexport class MyDurableObject extends DurableObject {\n  async process(user: UserAlias): Promise<void> {\n  }\n}\n",
            "interface User { name: string; age: number; }\ntype UserAlias = User;\nexport class MyDurableObject extends DurableObject {\n  async process(user: UserAlias): Promise<void> {\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            !changes.is_empty(),
            "Adding required property to interface referenced by type alias SHOULD be breaking. Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_interface_with_nested_interface_property() {
        // Test interface with a property that is another interface
        let (base_dir, head_dir) = setup_fixture(
            "interface Inner { value: string; }\ninterface Outer { inner: Inner; }\nexport class MyDurableObject extends DurableObject {\n  async process(data: Outer): Promise<void> {\n  }\n}\n",
            "interface Inner { value: string; extra: number; }\ninterface Outer { inner: Inner; }\nexport class MyDurableObject extends DurableObject {\n  async process(data: Outer): Promise<void> {\n  }\n}\n",
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            !changes.is_empty(),
            "Adding required property to nested interface SHOULD be breaking. Changes: {:?}",
            changes
        );
    }

    // Helper for setting up multi-file fixtures
    fn setup_multi_file_fixture(
        base_files: &[(&str, &str)],
        head_files: &[(&str, &str)],
    ) -> (PathBuf, PathBuf) {
        let counter = TEST_COUNTER.fetch_add(1, Ordering::SeqCst);
        let temp_dir =
            std::env::temp_dir().join(format!("tenet_test_{}_{}", std::process::id(), counter));
        let base_dir = temp_dir.join("base");
        let head_dir = temp_dir.join("head");

        fs::create_dir_all(&base_dir).unwrap();
        fs::create_dir_all(&head_dir).unwrap();

        // Add import from cloudflare:workers for worker.ts files
        let import_line =
            "import { DurableObject, WorkerEntrypoint } from \"cloudflare:workers\";\n";

        for (filename, content) in base_files {
            let content_with_import =
                if filename.contains("worker") && content.contains("extends DurableObject") {
                    format!("{}{}", import_line, content)
                } else {
                    content.to_string()
                };
            fs::write(base_dir.join(filename), content_with_import).unwrap();
        }
        for (filename, content) in head_files {
            let content_with_import =
                if filename.contains("worker") && content.contains("extends DurableObject") {
                    format!("{}{}", import_line, content)
                } else {
                    content.to_string()
                };
            fs::write(head_dir.join(filename), content_with_import).unwrap();
        }

        (base_dir, head_dir)
    }

    #[test]
    fn test_multi_file_imported_type_breaking_change() {
        // Test that breaking changes in imported types are detected
        let (base_dir, head_dir) = setup_multi_file_fixture(
            &[
                ("types.ts", "export interface User { name: string; }"),
                ("worker.ts", "import { User } from './types';\nexport class MyDurableObject extends DurableObject {\n  async process(user: User): Promise<void> {\n  }\n}\n"),
            ],
            &[
                ("types.ts", "export interface User { name: string; age: number; }"),
                ("worker.ts", "import { User } from './types';\nexport class MyDurableObject extends DurableObject {\n  async process(user: User): Promise<void> {\n  }\n}\n"),
            ],
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            !changes.is_empty(),
            "Adding required property to imported type SHOULD be breaking. Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_multi_file_imported_type_alias_chain() {
        // Test that breaking changes in chained type aliases across files are detected
        let (base_dir, head_dir) = setup_multi_file_fixture(
            &[
                ("types.ts", "export type BaseConfig = { url: string; };\nexport type AppConfig = BaseConfig & { debug: boolean; };"),
                ("worker.ts", "import { AppConfig } from './types';\nexport class MyDurableObject extends DurableObject {\n  async configure(config: AppConfig): Promise<void> {\n  }\n}\n"),
            ],
            &[
                ("types.ts", "export type BaseConfig = { url: string; timeout: number; };\nexport type AppConfig = BaseConfig & { debug: boolean; };"),
                ("worker.ts", "import { AppConfig } from './types';\nexport class MyDurableObject extends DurableObject {\n  async configure(config: AppConfig): Promise<void> {\n  }\n}\n"),
            ],
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            !changes.is_empty(),
            "Adding required property to base of imported chained type alias SHOULD be breaking. Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_multi_file_interface_extends_across_files() {
        // Test interface extending another interface from a different file
        let (base_dir, head_dir) = setup_multi_file_fixture(
            &[
                ("base-types.ts", "export interface Entity { id: string; }"),
                ("models.ts", "import { Entity } from './base-types';\nexport interface User extends Entity { name: string; }"),
                ("worker.ts", "import { User } from './models';\nexport class MyDurableObject extends DurableObject {\n  async process(user: User): Promise<void> {\n  }\n}\n"),
            ],
            &[
                ("base-types.ts", "export interface Entity { id: string; version: number; }"),
                ("models.ts", "import { Entity } from './base-types';\nexport interface User extends Entity { name: string; }"),
                ("worker.ts", "import { User } from './models';\nexport class MyDurableObject extends DurableObject {\n  async process(user: User): Promise<void> {\n  }\n}\n"),
            ],
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            !changes.is_empty(),
            "Adding required property to interface in separate file SHOULD be breaking. Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_multi_file_removing_property_is_not_breaking() {
        // Test that removing a property from an imported type is NOT breaking (widening)
        let (base_dir, head_dir) = setup_multi_file_fixture(
            &[
                ("types.ts", "export interface User { name: string; extra: number; }"),
                ("worker.ts", "import { User } from './types';\nexport class MyDurableObject extends DurableObject {\n  async process(user: User): Promise<void> {\n  }\n}\n"),
            ],
            &[
                ("types.ts", "export interface User { name: string; }"),
                ("worker.ts", "import { User } from './types';\nexport class MyDurableObject extends DurableObject {\n  async process(user: User): Promise<void> {\n  }\n}\n"),
            ],
        );

        let base_classes = extract_classes(&base_dir);
        let head_classes = extract_classes(&head_dir);
        let changes = compare_classes(&base_classes, &head_classes);

        cleanup(&base_dir);

        assert!(
            changes.is_empty(),
            "Removing property from imported type should NOT be breaking (widening). Changes: {:?}",
            changes
        );
    }
}

// ============================================================================
// Test: Path Aliases with tsconfig.json
// ============================================================================

#[test]
fn test_path_aliases_with_tsconfig() {
    // This test uses the path_aliases fixture which has tsconfig.json with paths configuration.
    // The base version has RequestData { id, payload, timestamp }
    // The head version adds a required property: RequestData { id, payload, timestamp, priority }
    //
    // The import uses path alias: import { RequestData } from "@types/request"
    // which should resolve to src/types/request.ts

    let changes = compare_fixtures_with_tsconfig("path_aliases", true);

    // Should detect breaking change: adding required property to a parameter type
    let has_breaking = has_change_type(&changes, |c| {
        matches!(
            c,
            BreakingChange::ParameterTypeChanged {
                method_name,
                param_name,
                ..
            } if method_name == "processRequest" && param_name == "data"
        )
    });

    assert!(
        has_breaking,
        "Should detect breaking change in parameter type imported via path alias. Changes: {:?}",
        changes
    );
}

// ============================================================================
// Test: External Types from node_modules
// ============================================================================

#[test]
fn test_external_types_from_node_modules() {
    // This test uses the external_types fixture which has types imported from
    // a mock @cloudflare/workers-types in node_modules.
    //
    // The base version has RequestInfo { url, method, headers? }
    // The head version adds a required property: RequestInfo { url, method, headers?, body }
    //
    // The class uses: handleRequest(request: RequestInfo): Promise<ResponseInit>
    // Since RequestInfo now requires 'body', this is a breaking change.

    let changes = compare_fixtures_with_tsconfig("external_types", true);

    // Should detect breaking change: adding required property to external type
    let has_breaking = has_change_type(&changes, |c| {
        matches!(
            c,
            BreakingChange::ParameterTypeChanged {
                method_name,
                param_name,
                ..
            } if method_name == "handleRequest" && param_name == "request"
        )
    });

    assert!(
        has_breaking,
        "Should detect breaking change in parameter type from external node_modules type. Changes: {:?}",
        changes
    );
}

// ============================================================================
// Test: Asymmetric Resolution (CI false-positive regression test)
//
// Reproduces the bug where tenet reports false breaking changes when the base
// side has node_modules (types resolve to Named) but the head doesn't (types
// stay as TypeReference). This happens in CI where the checkout is fresh.
// ============================================================================

#[test]
fn test_asymmetric_resolution_no_false_positives() {
    // Base resolves BranchInfo/LoanStatus to Named via node_modules/library-types; head has
    // no node_modules, so they stay TypeReference. Identical sources must yield zero changes.

    let changes = compare_fixtures_with_tsconfig("asymmetric_resolution", false);

    assert!(
        changes.is_empty(),
        "Identical code with asymmetric node_modules resolution should produce ZERO \
         breaking changes (this was the CI false-positive bug). Got {} changes: {:?}",
        changes.len(),
        changes
    );
}

// Regression: a typo-fix rename of a nested type defined beside the imported outer type,
// but not imported by the worker, must not fall back to a name-only comparison.

#[test]
fn test_nested_type_renamed_same_structure_no_false_positive() {
    let changes = compare_fixtures("nested_type_renamed");

    assert!(
        changes.is_empty(),
        "Renaming a nested type while keeping its structure identical should \
         produce ZERO breaking changes. Got {} changes: {:?}",
        changes.len(),
        changes
    );
}

// ============================================================================
// Test: Transitive Inheritance (FinalDO -> MiddleDO -> DurableObject)
// ============================================================================

#[test]
fn test_transitive_inheritance_same_file() {
    // Test that we detect classes that inherit from DurableObject through
    // an intermediate class in the same file.
    //
    // Structure: FinalDO extends MiddleDO extends DurableObject
    // The base version has FinalDO with processData method
    // The head version removes processData method (breaking change)

    let base_dir = PathBuf::from("tests/fixtures/transitive_inheritance_same_file/base");
    let classes = extract_classes(&base_dir);

    // Should detect FinalDO as a DurableObject class via transitive inheritance
    let final_do = classes.iter().find(|c| c.name == "FinalDO");
    assert!(
        final_do.is_some(),
        "FinalDO should be detected as a DurableObject class via transitive inheritance. Found classes: {:?}",
        classes.iter().map(|c| &c.name).collect::<Vec<_>>()
    );

    // Verify breaking change detection works for transitively inherited classes
    let changes = compare_fixtures("transitive_inheritance_same_file");

    let has_breaking = has_change_type(&changes, |c| {
        matches!(
            c,
            BreakingChange::MethodRemoved {
                class_name,
                method_name,
                ..
            } if class_name == "FinalDO" && method_name == "processData"
        )
    });

    assert!(
        has_breaking,
        "Should detect breaking change (method removed) in transitively inherited class. Changes: {:?}",
        changes
    );
}

#[test]
fn test_transitive_inheritance_same_package() {
    // Test that we detect classes that inherit from DurableObject through
    // an intermediate class in a different file in the same package.
    //
    // Structure: FinalDO (worker.ts) extends MiddleDO (base-do.ts) extends DurableObject

    let base_dir = PathBuf::from("tests/fixtures/transitive_inheritance_same_package/base");
    let classes = extract_classes(&base_dir);

    // Should detect FinalDO as a DurableObject class via transitive inheritance
    let final_do = classes.iter().find(|c| c.name == "FinalDO");
    assert!(
        final_do.is_some(),
        "FinalDO should be detected as a DurableObject class via transitive inheritance from different file. Found classes: {:?}",
        classes.iter().map(|c| &c.name).collect::<Vec<_>>()
    );

    // Verify breaking change detection works
    let changes = compare_fixtures("transitive_inheritance_same_package");

    let has_breaking = has_change_type(&changes, |c| {
        matches!(
            c,
            BreakingChange::MethodRemoved {
                class_name,
                method_name,
                ..
            } if class_name == "FinalDO" && method_name == "processData"
        )
    });

    assert!(
        has_breaking,
        "Should detect breaking change in class with transitive inheritance from same package. Changes: {:?}",
        changes
    );
}

#[test]
fn test_transitive_inheritance_external_package() {
    // Test that we detect classes that inherit from DurableObject through
    // an intermediate class from an external package (node_modules).
    //
    // Structure: FinalDO extends MiddleDO (from base-classes package) extends DurableObject

    let base_dir = PathBuf::from("tests/fixtures/transitive_inheritance_external/base");
    let classes = extract_classes(&base_dir);

    // Should detect FinalDO as a DurableObject class via transitive inheritance
    let final_do = classes.iter().find(|c| c.name == "FinalDO");
    assert!(
        final_do.is_some(),
        "FinalDO should be detected as a DurableObject class via transitive inheritance from external package. Found classes: {:?}",
        classes.iter().map(|c| &c.name).collect::<Vec<_>>()
    );

    // Verify breaking change detection works
    let changes = compare_fixtures_with_tsconfig("transitive_inheritance_external", true);

    let has_breaking = has_change_type(&changes, |c| {
        matches!(
            c,
            BreakingChange::MethodRemoved {
                class_name,
                method_name,
                ..
            } if class_name == "FinalDO" && method_name == "processData"
        )
    });

    assert!(
        has_breaking,
        "Should detect breaking change in class with transitive inheritance from external package. Changes: {:?}",
        changes
    );
}

// ============================================================================
// Test: Import Source Validation
// ============================================================================

#[test]
fn test_import_source_validation_cloudflare_workers() {
    // Test that classes extending DurableObject/WorkerEntrypoint from cloudflare:workers
    // are properly detected, including namespace imports (import * as cf)

    let base_dir = PathBuf::from("tests/fixtures/import_source_validation/base");
    let classes = extract_classes(&base_dir);

    // Should detect all three classes: ValidDO, ValidNamespaceDO, ValidWE
    let class_names: Vec<&str> = classes.iter().map(|c| c.name.as_str()).collect();

    assert!(
        class_names.contains(&"ValidDO"),
        "Should detect ValidDO (direct import from cloudflare:workers). Found: {:?}",
        class_names
    );
    assert!(
        class_names.contains(&"ValidNamespaceDO"),
        "Should detect ValidNamespaceDO (namespace import from cloudflare:workers). Found: {:?}",
        class_names
    );
    assert!(
        class_names.contains(&"ValidWE"),
        "Should detect ValidWE (WorkerEntrypoint from cloudflare:workers). Found: {:?}",
        class_names
    );

    // Verify breaking change detection works
    let changes = compare_fixtures("import_source_validation");

    let has_breaking = has_change_type(&changes, |c| {
        matches!(
            c,
            BreakingChange::MethodRemoved {
                class_name,
                method_name,
                ..
            } if class_name == "ValidDO" && method_name == "processData"
        )
    });

    assert!(
        has_breaking,
        "Should detect breaking change in class with valid cloudflare:workers import. Changes: {:?}",
        changes
    );
}

#[test]
fn test_invalid_import_source_not_detected() {
    // Test that classes extending a fake DurableObject (not from cloudflare:workers)
    // are NOT detected

    let base_dir = PathBuf::from("tests/fixtures/invalid_import_source/base");
    let classes = extract_classes(&base_dir);

    // Should NOT detect FakeDO since it extends a local DurableObject class
    let class_names: Vec<&str> = classes.iter().map(|c| c.name.as_str()).collect();

    assert!(
        !class_names.contains(&"FakeDO"),
        "Should NOT detect FakeDO (extends fake DurableObject, not from cloudflare:workers). Found: {:?}",
        class_names
    );

    // Verify no breaking changes are detected (since the class shouldn't be tracked)
    let changes = compare_fixtures("invalid_import_source");

    assert!(
        changes.is_empty(),
        "Should NOT detect any breaking changes for classes with invalid import source. Changes: {:?}",
        changes
    );
}

#[test]
fn test_reexport_from_valid_source() {
    // Test that classes extending DurableObject from a file that re-exports
    // from cloudflare:workers are properly detected

    let base_dir = PathBuf::from("tests/fixtures/reexport_valid_source/base");
    let classes = extract_classes(&base_dir);

    // Should detect ReexportedDO
    let class_names: Vec<&str> = classes.iter().map(|c| c.name.as_str()).collect();

    assert!(
        class_names.contains(&"ReexportedDO"),
        "Should detect ReexportedDO (re-exported from cloudflare:workers via types.ts). Found: {:?}",
        class_names
    );

    // Verify breaking change detection works
    let changes = compare_fixtures("reexport_valid_source");

    let has_breaking = has_change_type(&changes, |c| {
        matches!(
            c,
            BreakingChange::MethodRemoved {
                class_name,
                method_name,
                ..
            } if class_name == "ReexportedDO" && method_name == "processData"
        )
    });

    assert!(
        has_breaking,
        "Should detect breaking change in class with re-exported cloudflare:workers import. Changes: {:?}",
        changes
    );
}

mod type_checker_integration {
    use super::*;
    use std::path::Path;
    use std::process::Command;

    #[cfg(not(feature = "bundled-tsrs"))]
    #[test]
    fn unbundled_checker_does_not_search_the_workspace() {
        let tmp = tempfile::tempdir().unwrap();
        let bin = tmp.path().join("node_modules/.bin");
        std::fs::create_dir_all(&bin).unwrap();
        let name = if cfg!(windows) { "tsrs.cmd" } else { "tsrs" };
        std::fs::write(bin.join(name), "").unwrap();
        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .env("PATH", tmp.path())
            .current_dir(tmp.path())
            .args(["snapshot", "--dir", "."])
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert_eq!(output.status.code(), Some(2));
        assert!(stderr.contains("tsrs not found"), "{stderr}");
    }

    #[test]
    fn warns_about_retired_settings_without_losing_valid_config() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join("tenet.json"),
            r#"{checker:"tsgo",tsgoTimeout:9,tsrsTimeout:15}"#,
        )
        .unwrap();
        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .env("RUST_LOG", "tenet=info")
            .args(["snapshot", "--dir"])
            .arg(tmp.path())
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("'checker' is ignored"), "{stderr}");
        assert!(stderr.contains("'tsgoTimeout' is ignored"), "{stderr}");
        assert_eq!(tenet::load_tenet_config(tmp.path()).tsrs_timeout, Some(15));
    }

    fn extract_classes_with_checker(dir: &Path, tsconfig: Option<&Path>) -> Vec<ClassDefinition> {
        let files = discover_typescript_files(dir).expect("Failed to discover files");

        let mut registry = TypeRegistry::with_checker(dir, tsconfig, &Checker::default())
            .expect("Failed to create TypeRegistry with the type checker");
        let mut all_classes = Vec::new();

        // First pass: collect type definitions and register file contents
        for file_path in &files {
            let parsed_file = read_file(file_path, dir).expect("Failed to read file");
            let allocator = Allocator::default();

            registry.register_file_content(&parsed_file.relative_path, parsed_file.source.clone());

            let parse_result = parse_typescript(&parsed_file.source, file_path, &allocator)
                .expect("Failed to parse");
            let mut extractor =
                TypeExtractor::new(parsed_file.relative_path.clone(), &mut registry);
            extractor.visit_program(&parse_result.program);
        }

        for file_path in &files {
            let parsed_file = read_file(file_path, dir).expect("Failed to read file");
            let allocator = Allocator::default();
            let parse_result = parse_typescript(&parsed_file.source, file_path, &allocator)
                .expect("Failed to parse");
            let mut extractor = TypeExtractor::with_source(
                parsed_file.relative_path.clone(),
                &mut registry,
                &parsed_file.source,
            );
            extractor.visit_program(&parse_result.program);
            all_classes.extend(extractor.classes);
        }

        let (hits, misses) = registry.checker_cache_stats();
        println!("tsrs cache stats: {} hits, {} misses", hits, misses);

        all_classes
    }

    fn compare_fixtures_with_checker(fixture_name: &str) -> Vec<BreakingChange> {
        let base_dir = PathBuf::from(format!("tests/fixtures/{}/base", fixture_name));
        let head_dir = PathBuf::from(format!("tests/fixtures/{}/head", fixture_name));

        let base_tsconfig = base_dir.join("tsconfig.json");
        let head_tsconfig = head_dir.join("tsconfig.json");

        let base_tsconfig_ref = if base_tsconfig.exists() {
            Some(base_tsconfig.as_path())
        } else {
            None
        };

        let head_tsconfig_ref = if head_tsconfig.exists() {
            Some(head_tsconfig.as_path())
        } else {
            None
        };

        let base_classes = extract_classes_with_checker(&base_dir, base_tsconfig_ref);
        let head_classes = extract_classes_with_checker(&head_dir, head_tsconfig_ref);

        compare_classes(&base_classes, &head_classes)
    }

    #[cfg(feature = "bundled-tsrs")]
    #[test]
    fn test_in_process_tsrs_breaking_changes() {
        assert!(Checker::default().is_in_process());
        for (fixture, expected) in [
            ("zod_schema", ["createUser", "updateConfig"]),
            ("generic_types", ["processContainer", "processWrapped"]),
        ] {
            let changes = compare_fixtures_with_checker(fixture);
            let mut methods: Vec<_> = changes
                .iter()
                .map(|change| match change {
                    BreakingChange::ParameterTypeChanged { method_name, .. } => {
                        method_name.as_str()
                    }
                    other => panic!("{fixture}: unexpected change: {other:?}"),
                })
                .collect();
            methods.sort_unstable();
            assert_eq!(methods, expected, "{fixture}");
        }
    }

    #[test]
    fn test_zod_schema_breaking_change() {
        // Both versions spell the type as z.infer. Only the expanded schemas
        // reveal the new required role and region fields.

        let changes = compare_fixtures_with_checker("zod_schema");

        // Should detect breaking change in createUser method
        // (User type now requires 'role' field)
        let has_create_user_breaking = has_change_type(&changes, |c| {
            matches!(
                c,
                BreakingChange::ParameterTypeChanged {
                    method_name,
                    param_name,
                    ..
                } if method_name == "createUser" && param_name == "input"
            )
        });

        // Should detect breaking change in updateConfig method
        // (Config type now requires 'region' field)
        let has_update_config_breaking = has_change_type(&changes, |c| {
            matches!(
                c,
                BreakingChange::ParameterTypeChanged {
                    method_name,
                    param_name,
                    ..
                } if method_name == "updateConfig" && param_name == "config"
            )
        });

        // Note: For return types (getUsers), removing a property from the return type
        // would be breaking, but adding a property is NOT breaking (narrowing).
        // So getUsers should NOT show a breaking change.

        assert!(
            has_create_user_breaking,
            "Should detect breaking change in createUser due to new required 'role' field in User type. Changes: {:?}",
            changes
        );

        assert!(
            has_update_config_breaking,
            "Should detect breaking change in updateConfig due to new required 'region' field in Config type. Changes: {:?}",
            changes
        );
    }

    #[test]
    fn test_type_parser_unit() {
        use tenet::type_checker::parse_type_string;
        use tenet::types::ResolvedType;

        // Test parsing a resolved Zod type
        let type_str = "{ id: string; name: string; email: string }";
        let parsed = parse_type_string(type_str);

        match parsed {
            ResolvedType::Object(obj) => {
                assert_eq!(obj.properties.len(), 3);
                let prop_names: Vec<&str> =
                    obj.properties.iter().map(|p| p.name.as_str()).collect();
                assert!(prop_names.contains(&"id"));
                assert!(prop_names.contains(&"name"));
                assert!(prop_names.contains(&"email"));
            }
            other => panic!("Expected Object type, got {:?}", other),
        }

        // Test parsing type with union
        let union_type = "\"admin\" | \"user\"";
        let parsed_union = parse_type_string(union_type);

        match parsed_union {
            ResolvedType::Union(members) => {
                assert_eq!(members.len(), 2);
            }
            other => panic!("Expected Union type, got {:?}", other),
        }
    }

    #[test]
    fn test_extract_type_from_hover() {
        use tenet::type_checker::extract_type_from_hover;

        // Test various hover formats
        assert_eq!(extract_type_from_hover("const x: string"), Some("string"));

        assert_eq!(
            extract_type_from_hover("(property) foo: { id: string }"),
            Some("{ id: string }")
        );

        assert_eq!(
            extract_type_from_hover("type User = { name: string; age: number }"),
            Some("{ name: string; age: number }")
        );

        assert_eq!(
            extract_type_from_hover("let y: number | null"),
            Some("number | null")
        );
    }

    #[test]
    fn test_generic_types_breaking_change() {
        // The type arguments are unchanged, but Container and Wrapper gained
        // required fields that callers of the old API don't supply.

        let changes = compare_fixtures_with_checker("generic_types");

        // Should detect breaking change in processContainer method
        // (Container<string> now requires 'version' field)
        let has_container_breaking = has_change_type(&changes, |c| {
            matches!(
                c,
                BreakingChange::ParameterTypeChanged {
                    method_name,
                    param_name,
                    ..
                } if method_name == "processContainer" && param_name == "container"
            )
        });

        // Should detect breaking change in processWrapped method
        // (Wrapper<{id: string}> now requires 'source' field)
        let has_wrapped_breaking = has_change_type(&changes, |c| {
            matches!(
                c,
                BreakingChange::ParameterTypeChanged {
                    method_name,
                    param_name,
                    ..
                } if method_name == "processWrapped" && param_name == "wrapped"
            )
        });

        // Map is a built-in type - we use fast path and don't query tsrs
        // So processMap should NOT show a breaking change
        let has_map_breaking = has_change_type(&changes, |c| {
            matches!(
                c,
                BreakingChange::ParameterTypeChanged {
                    method_name,
                    ..
                } if method_name == "processMap"
            )
        });

        assert!(
            has_container_breaking,
            "Should detect breaking change in processContainer due to new required 'version' field in Container<T>. Changes: {:?}",
            changes
        );

        assert!(
            has_wrapped_breaking,
            "Should detect breaking change in processWrapped due to new required 'source' field in Wrapper<T>. Changes: {:?}",
            changes
        );

        assert!(
            !has_map_breaking,
            "Should NOT detect breaking change in processMap (Map is a built-in type). Changes: {:?}",
            changes
        );
    }
}

// ============================================================================
// Test: Monorepo Support
// ============================================================================

mod monorepo {
    use std::path::PathBuf;
    use tenet::reporter::create_monorepo_result;
    use tenet::types::PackageResult;
    use tenet::workspace::{is_monorepo, WorkspaceInfo, WorkspaceManager};
    use tenet::wrangler::WranglerConfig;

    #[test]
    fn test_monorepo_detection_basic() {
        // Test that we can detect a pnpm monorepo
        let base_dir = PathBuf::from("tests/fixtures/monorepo_basic/base");

        assert!(
            is_monorepo(&base_dir),
            "Should detect monorepo_basic/base as a monorepo"
        );

        let workspace = WorkspaceInfo::detect(&base_dir)
            .expect("Failed to detect workspace")
            .expect("Should have detected a workspace");

        assert_eq!(
            workspace.manager,
            WorkspaceManager::Pnpm,
            "Should detect pnpm workspace manager"
        );

        // Should have 3 packages: api-worker, backend-worker, shared
        assert_eq!(
            workspace.packages.len(),
            3,
            "Should have 3 packages. Found: {:?}",
            workspace.packages.keys().collect::<Vec<_>>()
        );

        // Check worker packages
        let workers = workspace.worker_packages();
        assert_eq!(
            workers.len(),
            2,
            "Should have 2 worker packages. Found: {:?}",
            workers.iter().map(|p| &p.name).collect::<Vec<_>>()
        );

        // Check shared packages
        let shared = workspace.shared_packages();
        assert_eq!(
            shared.len(),
            1,
            "Should have 1 shared package. Found: {:?}",
            shared.iter().map(|p| &p.name).collect::<Vec<_>>()
        );
    }

    #[test]
    fn test_wrangler_config_parsing() {
        // Test parsing wrangler.toml from api-worker
        let config_path =
            PathBuf::from("tests/fixtures/monorepo_basic/base/packages/api-worker/wrangler.toml");

        let config = WranglerConfig::parse(&config_path).expect("Failed to parse wrangler.toml");

        assert_eq!(config.name, Some("api-worker".to_string()));
        assert_eq!(config.main, PathBuf::from("src/index.ts"));

        // Check service bindings
        let services = config.get_services(None);
        assert_eq!(services.len(), 1, "Should have 1 service binding");
        assert_eq!(services[0].binding, "BACKEND");
        assert_eq!(services[0].service, "backend-worker");
    }

    #[test]
    fn test_wrangler_config_with_environments() {
        // Test parsing wrangler.toml with environment-specific configurations
        let config_path =
            PathBuf::from("tests/fixtures/monorepo_envs/base/packages/api-worker/wrangler.toml");

        let config = WranglerConfig::parse(&config_path)
            .expect("Failed to parse wrangler.toml with environments");

        // Check default environment
        let default_services = config.get_services(None);
        assert_eq!(default_services[0].service, "backend-worker");

        // Check staging environment
        let staging_services = config.get_services(Some("staging"));
        assert_eq!(staging_services[0].service, "backend-worker-staging");

        // Check production environment
        let prod_services = config.get_services(Some("production"));
        assert_eq!(prod_services[0].service, "backend-worker-prod");
    }

    #[test]
    fn test_monorepo_result_creation() {
        // Test creating a MonorepoResult
        let packages = vec![
            PackageResult {
                package_name: "@myorg/api-worker".to_string(),
                package_path: "packages/api-worker".to_string(),
                breaking_changes: vec![],
                classes_checked: 1,
            },
            PackageResult {
                package_name: "@myorg/backend-worker".to_string(),
                package_path: "packages/backend-worker".to_string(),
                breaking_changes: vec![],
                classes_checked: 1,
            },
        ];

        let result = create_monorepo_result(packages, vec![], vec![], Some("staging".to_string()));

        assert_eq!(result.summary.packages_analyzed, 2);
        assert_eq!(result.summary.environment, Some("staging".to_string()));
        assert_eq!(result.summary.breaking_changes_count, 0);
        assert_eq!(result.summary.service_binding_impacts_count, 0);
        assert_eq!(result.summary.forwards_compat_impacts_count, 0);
    }

    #[test]
    fn test_monorepo_envs_detection() {
        // Test that we can detect a monorepo with environment configurations
        let base_dir = PathBuf::from("tests/fixtures/monorepo_envs/base");

        assert!(
            is_monorepo(&base_dir),
            "Should detect monorepo_envs/base as a monorepo"
        );

        let workspace = WorkspaceInfo::detect(&base_dir)
            .expect("Failed to detect workspace")
            .expect("Should have detected a workspace");

        // Check that worker packages have wrangler configs
        for worker in workspace.worker_packages() {
            assert!(
                worker.wrangler_config.is_some(),
                "Worker package {} should have wrangler config",
                worker.name
            );
        }
    }

    #[test]
    fn test_service_binding_detection() {
        // Test that service bindings are properly detected
        let base_dir = PathBuf::from("tests/fixtures/monorepo_basic/base");

        let workspace = WorkspaceInfo::detect(&base_dir)
            .expect("Failed to detect workspace")
            .expect("Should have detected a workspace");

        // Find the api-worker package
        let api_worker = workspace
            .packages
            .get("@myorg/api-worker")
            .expect("Should find @myorg/api-worker");

        assert!(
            api_worker.is_worker,
            "api-worker should be a worker package"
        );

        let config = api_worker
            .wrangler_config
            .as_ref()
            .expect("api-worker should have wrangler config");

        let services = config.get_services(None);
        assert!(
            !services.is_empty(),
            "api-worker should have service bindings"
        );
        assert_eq!(services[0].service, "backend-worker");
    }

    #[test]
    fn test_monorepo_cli_basic() {
        // Test running the CLI in monorepo mode
        use std::process::Command;

        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "--base",
                "tests/fixtures/monorepo_basic/base",
                "--head",
                "tests/fixtures/monorepo_basic/head",
                "--format",
                "json",
            ])
            .output()
            .expect("Failed to run tenet CLI");

        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);

        // CLI should exit with 1 (breaking changes found)
        assert!(
            output.status.code() == Some(1),
            "CLI should exit with code 1 (breaking changes found). stderr: {}",
            stderr
        );

        // Parse the JSON output
        let result: serde_json::Value = serde_json::from_str(&stdout)
            .expect(&format!("Failed to parse JSON output: {}", stdout));

        // Check that we got a monorepo result with packages
        assert!(
            result.get("packages").is_some(),
            "Should have 'packages' field in JSON output. Got: {}",
            stdout
        );

        let packages = result["packages"]
            .as_array()
            .expect("packages should be an array");

        // Should have analyzed 2 worker packages
        assert!(
            packages.len() >= 2,
            "Should have analyzed at least 2 packages. Got: {:?}",
            packages
                .iter()
                .map(|p| p["package_name"].as_str())
                .collect::<Vec<_>>()
        );

        // Check summary
        let summary = &result["summary"];
        assert!(
            summary["breaking_changes_count"].as_u64().unwrap() > 0,
            "Should have detected breaking changes. Summary: {:?}",
            summary
        );
    }

    #[test]
    fn test_monorepo_skips_package_without_typescript() {
        // Regression: a worker package can carry a wrangler config but have no
        // TypeScript sources (e.g. Python Workers). Such a package must be
        // skipped, not abort the whole run with a "no TypeScript files" error.
        use std::process::Command;

        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "--base",
                "tests/fixtures/monorepo_python_worker/base",
                "--head",
                "tests/fixtures/monorepo_python_worker/head",
                "--format",
                "json",
            ])
            .output()
            .expect("Failed to run tenet CLI");

        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);

        // No breaking changes and, crucially, no fatal error (exit code 2).
        assert_eq!(
            output.status.code(),
            Some(0),
            "CLI should exit 0 (no breaking changes, no error). stderr: {}",
            stderr
        );

        let result: serde_json::Value = serde_json::from_str(&stdout)
            .unwrap_or_else(|_| panic!("Failed to parse JSON output: {}", stdout));

        let analyzed: Vec<&str> = result["packages"]
            .as_array()
            .expect("packages should be an array")
            .iter()
            .filter_map(|p| p["package_name"].as_str())
            .collect();

        assert!(
            analyzed.contains(&"@myorg/api-worker"),
            "TypeScript worker should still be analyzed. Got: {:?}",
            analyzed
        );
        assert!(
            !analyzed.contains(&"@myorg/py-worker"),
            "Python worker (no TypeScript) should be skipped. Got: {:?}",
            analyzed
        );
    }

    #[test]
    fn test_monorepo_cli_with_env_flag() {
        // Test running the CLI with --env flag
        use std::process::Command;

        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "--base",
                "tests/fixtures/monorepo_envs/base",
                "--head",
                "tests/fixtures/monorepo_envs/head",
                "--env",
                "staging",
                "--format",
                "json",
            ])
            .output()
            .expect("Failed to run tenet CLI");

        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);

        // CLI should exit with 1 (breaking changes found - method removed)
        assert!(
            output.status.code() == Some(1),
            "CLI should exit with code 1 (breaking changes found). stderr: {}",
            stderr
        );

        // Parse the JSON output
        let result: serde_json::Value = serde_json::from_str(&stdout)
            .expect(&format!("Failed to parse JSON output: {}", stdout));

        // Check that environment is recorded in summary
        let summary = &result["summary"];
        assert_eq!(
            summary["environment"].as_str(),
            Some("staging"),
            "Should record the environment in summary"
        );
    }

    fn run_with_package_filter(package: &str) -> std::process::Output {
        std::process::Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "--base",
                "tests/fixtures/monorepo_basic/base",
                "--head",
                "tests/fixtures/monorepo_basic/head",
                "--packages",
                package,
                "--format",
                "json",
            ])
            .output()
            .expect("Failed to run tenet CLI")
    }

    #[test]
    fn rejects_unmatched_package_filter() {
        let output = run_with_package_filter("@myorg/missing");
        super::assert_empty_analysis_error(output, "No TypeScript worker packages");
    }

    #[test]
    fn test_monorepo_cli_with_packages_filter() {
        let output = run_with_package_filter("@myorg/api-worker");

        let stdout = String::from_utf8_lossy(&output.stdout);

        // Parse the JSON output
        let result: serde_json::Value = serde_json::from_str(&stdout)
            .expect(&format!("Failed to parse JSON output: {}", stdout));

        let packages = result["packages"]
            .as_array()
            .expect("packages should be an array");

        // Should only have analyzed the filtered package
        assert_eq!(
            packages.len(),
            1,
            "Should have analyzed only 1 filtered package. Got: {:?}",
            packages
                .iter()
                .map(|p| p["package_name"].as_str())
                .collect::<Vec<_>>()
        );

        assert_eq!(
            packages[0]["package_name"].as_str(),
            Some("@myorg/api-worker"),
            "Should have analyzed @myorg/api-worker"
        );
    }

    #[test]
    fn test_caller_detection_monorepo() {
        // Test that caller detection correctly identifies call sites affected by breaking changes
        use std::process::Command;

        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "--base",
                "tests/fixtures/caller_detection_monorepo/base",
                "--head",
                "tests/fixtures/caller_detection_monorepo/head",
                "--format",
                "json",
            ])
            .output()
            .expect("Failed to run tenet CLI");

        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);

        // CLI should exit with 1 (breaking changes found)
        assert!(
            output.status.code() == Some(1),
            "CLI should exit with code 1 (breaking changes found). stderr: {}\nstdout: {}",
            stderr,
            stdout
        );

        // Parse the JSON output
        let result: serde_json::Value = serde_json::from_str(&stdout)
            .expect(&format!("Failed to parse JSON output: {}", stdout));

        // Check for service binding impacts
        let impacts = result["service_binding_impacts"]
            .as_array()
            .expect("service_binding_impacts should be an array");

        // Should have at least one impact (breaking change in getUser)
        assert!(
            !impacts.is_empty(),
            "Should have service binding impacts. Got result: {}",
            stdout
        );

        // Find the getUser breaking change impact
        let get_user_impact = impacts
            .iter()
            .find(|impact| impact["breaking_change"]["method_name"].as_str() == Some("getUser"));

        assert!(
            get_user_impact.is_some(),
            "Should have impact for getUser method. Impacts: {:?}",
            impacts
        );

        let impact = get_user_impact.unwrap();

        // Check that affected_call_sites is populated
        let call_sites = impact["affected_call_sites"]
            .as_array()
            .expect("affected_call_sites should be an array");

        // We expect at least 2 call sites for getUser:
        // 1. In ApiWorker.fetch()
        // 2. In handleUserRequest()
        assert!(
            call_sites.len() >= 2,
            "Should have at least 2 affected call sites for getUser. Found {} call sites: {:?}",
            call_sites.len(),
            call_sites
        );

        // Verify call site details
        let has_fetch_call = call_sites.iter().any(|site| {
            site["callee_method"].as_str() == Some("getUser")
                && site["binding_name"].as_str() == Some("BACKEND")
        });

        assert!(
            has_fetch_call,
            "Should have call site for env.BACKEND.getUser(). Call sites: {:?}",
            call_sites
        );
    }

    /// Two packages have src/index.ts files of different lengths. Without workspace-relative
    /// keys, a hover in the longer file queries a nonexistent line in the shorter one.
    #[test]
    fn test_monorepo_file_path_collision_regression() {
        use std::process::Command;

        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "--base",
                "tests/fixtures/monorepo_file_path_collision/base",
                "--head",
                "tests/fixtures/monorepo_file_path_collision/head",
                "--format",
                "json",
            ])
            .output()
            .expect("Failed to run tenet CLI");

        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);

        // CLI should succeed without errors (exit code 0 means no breaking changes)
        // The important thing is that it doesn't crash with "bad line number" errors
        assert!(
            output.status.success(),
            "CLI should succeed without errors.\nstderr: {}\nstdout: {}",
            stderr,
            stdout
        );

        // Verify stderr doesn't contain the "bad line number" error that was the symptom of this bug
        assert!(
            !stderr.contains("bad line number"),
            "Should not have 'bad line number' errors in stderr.\nstderr: {}",
            stderr
        );

        // Parse the JSON output to verify we got valid results
        let result: serde_json::Value = serde_json::from_str(&stdout)
            .expect(&format!("Failed to parse JSON output: {}", stdout));

        // Check that we got a monorepo result with packages
        assert!(
            result.get("packages").is_some(),
            "Should have 'packages' field in JSON output. Got: {}",
            stdout
        );

        let packages = result["packages"]
            .as_array()
            .expect("packages should be an array");

        // Should have analyzed 2 worker packages (short-api and long-api)
        assert_eq!(
            packages.len(),
            2,
            "Should have analyzed exactly 2 packages. Got: {:?}",
            packages
                .iter()
                .map(|p| p["package_name"].as_str())
                .collect::<Vec<_>>()
        );

        // Both packages should have 0 breaking changes (no changes between base and head)
        for package in packages {
            let breaking_changes = package["breaking_changes"]
                .as_array()
                .expect("breaking_changes should be an array");
            assert!(
                breaking_changes.is_empty(),
                "Should have no breaking changes for {}. Got: {:?}",
                package["package_name"],
                breaking_changes
            );
        }
    }
}

// ============================================================================
// Caller Detection Module Tests
// ============================================================================

mod caller_detection {
    use tenet::caller_detector::detect_callers;
    use tenet::types::StubSource;

    #[test]
    fn test_detect_ctx_env_pattern() {
        // Pattern: ctx.env.BINDING.get(id) -> variable -> variable.method()
        let source = r#"
            async function reserveViaCtx(ctx: Context, sku: string) {
                const inventoryId = ctx.env.INVENTORY.idFromName(sku);
                const inventoryStub = ctx.env.INVENTORY.get(inventoryId);

                const result = await inventoryStub.reserveItem(
                    123,
                    "order-1",
                    sku,
                    { giftWrap: true },
                );
                return result;
            }
        "#;

        let result = detect_callers("test.ts", source, None);

        assert!(
            !result.call_sites.is_empty(),
            "Should detect call site for ctx.env.INVENTORY pattern. Found: {:?}",
            result.call_sites
        );

        let create_call = result
            .call_sites
            .iter()
            .find(|s| s.callee_method == "reserveItem");
        assert!(
            create_call.is_some(),
            "Should detect reserveItem call. Found methods: {:?}",
            result
                .call_sites
                .iter()
                .map(|s| &s.callee_method)
                .collect::<Vec<_>>()
        );

        let site = create_call.unwrap();
        assert_eq!(site.binding_name, "INVENTORY");
        assert_eq!(site.caller_function, "reserveViaCtx");
    }

    #[test]
    fn test_detect_this_env_pattern() {
        // Pattern: this.env.BINDING.get(id) -> variable -> variable.method()
        let source = r#"
            class OrderController {
                constructor(private env: Bindings) {}

                async reserve(sku: string) {
                    const stubId = this.env.INVENTORY.idFromName(sku);
                    const stub = this.env.INVENTORY.get(stubId);
                    return await stub.reserveItem(123, "order-1", sku, {});
                }
            }
        "#;

        let result = detect_callers("test.ts", source, None);

        let create_call = result
            .call_sites
            .iter()
            .find(|s| s.callee_method == "reserveItem");
        assert!(
            create_call.is_some(),
            "Should detect reserveItem call via this.env pattern. Found: {:?}",
            result.call_sites
        );

        let site = create_call.unwrap();
        assert_eq!(site.binding_name, "INVENTORY");
    }

    #[test]
    fn test_detect_namespace_variable_pattern() {
        // Pattern: const namespace = ctx.env.DO; namespace.get(id) -> stub.method()
        let source = r#"
            async function reserveViaVariable(ctx: Context, sku: string) {
                const namespace = ctx.env.INVENTORY;
                const stubId = namespace.idFromName(sku);
                const stub = namespace.get(stubId);
                return await stub.reserveItem(123, "order-1", sku, {});
            }
        "#;

        let result = detect_callers("test.ts", source, None);

        let create_call = result
            .call_sites
            .iter()
            .find(|s| s.callee_method == "reserveItem");
        assert!(
            create_call.is_some(),
            "Should detect reserveItem call via namespace variable pattern. Found: {:?}",
            result.call_sites
        );

        let site = create_call.unwrap();
        assert_eq!(site.binding_name, "INVENTORY");
    }

    #[test]
    fn test_detect_direct_env_access() {
        let source = r#"
            async function handleRequest(env: Env) {
                const result = await env.BACKEND.getUser("123");
                return result;
            }
        "#;

        let result = detect_callers("test.ts", source, None);
        assert_eq!(result.call_sites.len(), 1);

        let site = &result.call_sites[0];
        assert_eq!(site.binding_name, "BACKEND");
        assert_eq!(site.callee_method, "getUser");
        assert_eq!(site.caller_function, "handleRequest");
        assert!(matches!(site.stub_source, StubSource::DirectEnvAccess));
    }

    #[test]
    fn test_detect_do_get_pattern() {
        let source = r#"
            async function handleDO(env: Env) {
                const id = env.USER_DO.idFromName("test");
                const result = await env.USER_DO.get(id).updateProfile({ name: "John" });
                return result;
            }
        "#;

        let result = detect_callers("test.ts", source, None);
        assert_eq!(result.call_sites.len(), 1);

        let site = &result.call_sites[0];
        assert_eq!(site.binding_name, "USER_DO");
        assert_eq!(site.callee_method, "updateProfile");
        assert!(matches!(site.stub_source, StubSource::DurableObjectGet));
    }

    #[test]
    fn test_detect_variable_pattern() {
        let source = r#"
            async function handleRequest(env: Env) {
                const backend = env.BACKEND;
                const result = await backend.getUser("123");
                return result;
            }
        "#;

        let result = detect_callers("test.ts", source, None);
        assert_eq!(result.call_sites.len(), 1);

        let site = &result.call_sites[0];
        assert_eq!(site.binding_name, "BACKEND");
        assert_eq!(site.callee_method, "getUser");
        assert!(matches!(
            &site.stub_source,
            StubSource::Variable { variable_name } if variable_name == "backend"
        ));
    }

    #[test]
    fn test_detect_multiple_calls() {
        let source = r#"
            async function handleRequest(env: Env) {
                const user = await env.BACKEND.getUser("123");
                const posts = await env.BACKEND.getPosts("123");
                return { user, posts };
            }
        "#;

        let result = detect_callers("test.ts", source, None);
        assert_eq!(result.call_sites.len(), 2);

        let methods: Vec<_> = result.call_sites.iter().map(|s| &s.callee_method).collect();
        assert!(methods.contains(&&"getUser".to_string()));
        assert!(methods.contains(&&"getPosts".to_string()));
    }

    #[test]
    fn test_filter_known_bindings() {
        let source = r#"
            async function handleRequest(env: Env) {
                const a = await env.BACKEND.getUser("123");
                const b = await env.UNKNOWN.doThing();
                return { a, b };
            }
        "#;

        let known_bindings = vec!["BACKEND".to_string()];
        let result = detect_callers("test.ts", source, Some(&known_bindings));

        assert_eq!(
            result.call_sites.len(),
            1,
            "Should only detect calls to known bindings"
        );
        assert_eq!(result.call_sites[0].binding_name, "BACKEND");
    }

    // Wrappers like withRetry(stub).method() return their argument's type, so the
    // call must still be attributed to the stub's binding.

    #[test]
    fn test_detect_passthrough_wrapper_simple() {
        let source = r#"
            function withRetry<T extends object>(target: T): T {
                return target;
            }

            async function handleRequest(env: Env) {
                const inventoryId = env.INVENTORY.idFromName("test");
                const inventoryStub = env.INVENTORY.get(inventoryId);

                const result = await withRetry(inventoryStub).hasStock(
                    "store-1",
                    "sku-1",
                    1
                );
                return result;
            }
        "#;

        let result = detect_callers("test.ts", source, None);

        let wrapper_call = result
            .call_sites
            .iter()
            .find(|s| s.callee_method == "hasStock");

        assert!(
            wrapper_call.is_some(),
            "Should detect hasStock call through withRetry wrapper. Found: {:?}",
            result
                .call_sites
                .iter()
                .map(|s| &s.callee_method)
                .collect::<Vec<_>>()
        );

        let site = wrapper_call.unwrap();
        assert_eq!(site.binding_name, "INVENTORY");
        assert!(matches!(&site.stub_source, StubSource::Proxy { .. }));
    }

    #[test]
    fn test_detect_passthrough_wrapper_nested() {
        let source = r#"
            function withRetry<T extends object>(target: T): T { return target; }
            function withTimeout<T extends object>(target: T, options?: unknown): T { return target; }

            async function handleRequest(env: Env) {
                const inventoryId = env.INVENTORY.idFromName("test");
                const inventoryStub = env.INVENTORY.get(inventoryId);

                const result = await withRetry(withTimeout(inventoryStub)).hasStock(
                    "store-1",
                    "sku-1",
                    1
                );
                return result;
            }
        "#;

        let result = detect_callers("test.ts", source, None);

        let wrapper_call = result
            .call_sites
            .iter()
            .find(|s| s.callee_method == "hasStock");

        assert!(
            wrapper_call.is_some(),
            "Should detect call through nested wrappers. Found: {:?}",
            result
                .call_sites
                .iter()
                .map(|s| &s.callee_method)
                .collect::<Vec<_>>()
        );

        let site = wrapper_call.unwrap();
        assert_eq!(site.binding_name, "INVENTORY");
    }

    #[test]
    fn test_detect_both_direct_and_wrapper_calls() {
        // Test that both direct calls and wrapper calls are detected in the same function
        let source = r#"
            function withRetry<T extends object>(target: T): T { return target; }

            async function handleRequest(env: Env) {
                const inventoryId = env.INVENTORY.idFromName("test");
                const inventoryStub = env.INVENTORY.get(inventoryId);

                await inventoryStub.reserveItem("store-1", "sku-1", 1);

                const result = await withRetry(inventoryStub).hasStock(
                    "store-1",
                    "sku-1",
                    1
                );
                return result;
            }
        "#;

        let result = detect_callers("test.ts", source, None);

        let direct_call = result
            .call_sites
            .iter()
            .find(|s| s.callee_method == "reserveItem");
        let wrapper_call = result
            .call_sites
            .iter()
            .find(|s| s.callee_method == "hasStock");

        assert!(
            direct_call.is_some(),
            "Should detect direct call. Found: {:?}",
            result
                .call_sites
                .iter()
                .map(|s| &s.callee_method)
                .collect::<Vec<_>>()
        );

        assert!(
            wrapper_call.is_some(),
            "Should detect wrapper call. Found: {:?}",
            result
                .call_sites
                .iter()
                .map(|s| &s.callee_method)
                .collect::<Vec<_>>()
        );

        // Both should reference the same binding
        assert_eq!(direct_call.unwrap().binding_name, "INVENTORY");
        assert_eq!(wrapper_call.unwrap().binding_name, "INVENTORY");
    }

    #[test]
    fn test_detect_passthrough_wrapper_with_callback() {
        // Pattern: withRetry(() => env.DO.get(id)).method(), where the wrapper
        // accepts a callback that returns a stub.
        let source = r#"
            function withRetry<T extends object>(stubFn: () => T): T {
                return stubFn();
            }

            async function handleRequest(env: Env) {
                const inventoryId = env.INVENTORY.idFromName("test");

                const result = await withRetry(() => env.INVENTORY.get(inventoryId)).hasStock(
                    "store-1",
                    "sku-1",
                    1
                );
                return result;
            }
        "#;

        let result = detect_callers("test.ts", source, None);

        let wrapper_call = result
            .call_sites
            .iter()
            .find(|s| s.callee_method == "hasStock");

        assert!(
            wrapper_call.is_some(),
            "Should detect call through wrapper with callback. Found: {:?}",
            result
                .call_sites
                .iter()
                .map(|s| &s.callee_method)
                .collect::<Vec<_>>()
        );

        let site = wrapper_call.unwrap();
        assert_eq!(site.binding_name, "INVENTORY");
        assert!(matches!(&site.stub_source, StubSource::Proxy { .. }));
    }

    #[test]
    fn test_detect_passthrough_wrapper_callback_with_tracked_variable() {
        let source = r#"
            function withRetry<T extends object>(stubFn: () => T): T {
                return stubFn();
            }

            async function handleRequest(env: Env) {
                const inventoryId = env.INVENTORY.idFromName("test");
                const inventoryStub = env.INVENTORY.get(inventoryId);

                const result = await withRetry(() => inventoryStub).hasStock(
                    "store-1",
                    "sku-1",
                    1
                );
                return result;
            }
        "#;

        let result = detect_callers("test.ts", source, None);

        let wrapper_call = result
            .call_sites
            .iter()
            .find(|s| s.callee_method == "hasStock");

        assert!(
            wrapper_call.is_some(),
            "Should detect call through wrapper with callback returning tracked variable. Found: {:?}",
            result
                .call_sites
                .iter()
                .map(|s| &s.callee_method)
                .collect::<Vec<_>>()
        );

        let site = wrapper_call.unwrap();
        assert_eq!(site.binding_name, "INVENTORY");
    }
}
// ============================================================================
// Test: Snapshot Dump and Compare
// ============================================================================

mod snapshot {
    use std::fs;
    use std::path::PathBuf;
    use std::process::Command;

    fn temp_snapshot_path(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("tenet_test_snapshot_{}.d.ts", name))
    }

    #[test]
    fn test_snapshot_command_basic() {
        // Test the snapshot command on a simple fixture
        let output_path = temp_snapshot_path("snapshot_basic");

        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "snapshot",
                "--dir",
                "tests/fixtures/method_removed/base",
                "--out",
                output_path.to_str().unwrap(),
            ])
            .output()
            .expect("Failed to run tenet snapshot");

        let stderr = String::from_utf8_lossy(&output.stderr);

        assert!(
            output.status.success(),
            "snapshot command should succeed. stderr: {}",
            stderr
        );

        // Check that the file was created
        assert!(
            output_path.exists(),
            "Snapshot file should be created at {}",
            output_path.display()
        );

        // Check the content
        let content = fs::read_to_string(&output_path).expect("Failed to read snapshot");

        assert!(
            content.contains("Tenet API Snapshot"),
            "Should have snapshot header"
        );
        assert!(
            content.contains("MyDurableObject"),
            "Should have the class name"
        );
        assert!(
            content.contains("extends DurableObject"),
            "Should extend DurableObject"
        );
        assert!(content.contains("fetch"), "Should have the fetch method");
        assert!(
            content.contains("handleMessage"),
            "Should have the handleMessage method"
        );

        // Cleanup
        let _ = fs::remove_file(&output_path);
    }

    #[test]
    fn test_snapshot_command_with_types() {
        // Test that snapshot collects referenced types
        let output_path = temp_snapshot_path("snapshot_types");

        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "snapshot",
                "--dir",
                "tests/fixtures/multi_file_types/base",
                "--out",
                output_path.to_str().unwrap(),
            ])
            .output()
            .expect("Failed to run tenet snapshot");

        let stderr = String::from_utf8_lossy(&output.stderr);

        assert!(
            output.status.success(),
            "snapshot command should succeed. stderr: {}",
            stderr
        );

        // Check the content
        let content = fs::read_to_string(&output_path).expect("Failed to read snapshot");

        // Should include referenced types
        assert!(
            content.contains("type UserId"),
            "Should include UserId type alias"
        );
        assert!(
            content.contains("interface User"),
            "Should include User interface"
        );
        assert!(
            content.contains("type UserResponse"),
            "Should include UserResponse type alias"
        );
        assert!(
            content.contains("type AppConfig"),
            "Should include AppConfig type alias"
        );

        // Cleanup
        let _ = fs::remove_file(&output_path);
    }

    #[test]
    fn test_snapshot_with_external_package_types() {
        // Test that snapshot correctly handles types from external packages
        let output_path = temp_snapshot_path("snapshot_external");

        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "snapshot",
                "--dir",
                "tests/fixtures/external_types/base",
                "--out",
                output_path.to_str().unwrap(),
                "--allow-unresolved",
            ])
            .output()
            .expect("Failed to run tenet snapshot");

        let stderr = String::from_utf8_lossy(&output.stderr);

        assert!(
            output.status.success(),
            "snapshot command should succeed. stderr: {}",
            stderr
        );

        let content = fs::read_to_string(&output_path).expect("Failed to read snapshot");

        // Should have the class
        assert!(content.contains("class MyDO"), "Should have MyDO class");
        assert!(
            content.contains("extends DurableObject"),
            "Should extend DurableObject"
        );
        // Should have the method with external types (may be unknown if not resolved)
        assert!(
            content.contains("handleRequest"),
            "Should have handleRequest method"
        );

        // Cleanup
        let _ = fs::remove_file(&output_path);
    }

    #[test]
    fn test_snapshot_external_unresolvable_types_with_checker() {
        // Catalog.Media is ambient in the dependency, so leaving the alias unexpanded
        // would produce a snapshot that consumers cannot resolve on its own.
        let output_path = temp_snapshot_path("snapshot_external_unresolvable");

        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "snapshot",
                "--dir",
                "tests/fixtures/external_unresolvable_types/base",
                "--out",
                output_path.to_str().unwrap(),
                "--allow-unresolved",
            ])
            .output()
            .expect("Failed to run tenet snapshot");

        let stderr = String::from_utf8_lossy(&output.stderr);

        assert!(
            output.status.success(),
            "snapshot command should succeed. stderr: {}",
            stderr
        );

        let content = fs::read_to_string(&output_path).expect("Failed to read snapshot");

        // Should have the class
        assert!(
            content.contains("class MyDO"),
            "Should have MyDO class. Content:\n{}",
            content
        );

        assert!(
            !content.contains("Catalog.Media"),
            "AssetKind should not contain unresolvable Catalog.Media reference. Content:\n{}",
            content
        );

        // The AssetKind should be resolved to a union of string literals (from tsrs)
        // or at minimum should not have the unresolvable external reference
        assert!(
            content.contains("AssetKind"),
            "Should have AssetKind type. Content:\n{}",
            content
        );

        // Cleanup
        let _ = fs::remove_file(&output_path);
    }

    #[test]
    fn test_snapshot_with_source_tags() {
        // Test that snapshot includes @source tags for local types
        let output_path = temp_snapshot_path("snapshot_source_tags");

        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "snapshot",
                "--dir",
                "tests/fixtures/multi_file_types/base",
                "--out",
                output_path.to_str().unwrap(),
            ])
            .output()
            .expect("Failed to run tenet snapshot");

        assert!(
            output.status.success(),
            "snapshot command should succeed. stderr: {}",
            String::from_utf8_lossy(&output.stderr)
        );

        let content = fs::read_to_string(&output_path).expect("Failed to read snapshot");

        // Should have @source tags for local types
        assert!(
            content.contains("@source"),
            "Should have @source tags for local type definitions"
        );

        // Cleanup
        let _ = fs::remove_file(&output_path);
    }

    #[test]
    fn test_snapshot_with_enums() {
        // Test that snapshot correctly handles enum types
        // Using the nested_type_aliases fixture which may have enums, or create inline
        use std::sync::atomic::{AtomicUsize, Ordering};
        static COUNTER: AtomicUsize = AtomicUsize::new(0);

        let counter = COUNTER.fetch_add(1, Ordering::SeqCst);
        let temp_dir = std::env::temp_dir().join(format!("tenet_enum_snapshot_test_{}", counter));
        let _ = fs::create_dir_all(&temp_dir);

        // Create a worker with enum types
        let worker_content = r#"
import { DurableObject } from "cloudflare:workers";

export enum Status {
    Active = "active",
    Inactive = "inactive",
    Pending = "pending",
}

export enum Priority {
    Low = 1,
    Medium = 2,
    High = 3,
}

export class TaskDO extends DurableObject {
    async setStatus(status: Status): Promise<void> {}
    async getStatus(): Promise<Status> {
        return Status.Active;
    }
    async setPriority(p: Priority): Promise<void> {}
}
"#;
        fs::write(temp_dir.join("worker.ts"), worker_content).unwrap();

        let output_path = temp_snapshot_path("snapshot_enums");

        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "snapshot",
                "--dir",
                temp_dir.to_str().unwrap(),
                "--out",
                output_path.to_str().unwrap(),
                "--allow-unresolved",
            ])
            .output()
            .expect("Failed to run tenet snapshot");

        assert!(
            output.status.success(),
            "snapshot command should succeed. stderr: {}",
            String::from_utf8_lossy(&output.stderr)
        );

        let content = fs::read_to_string(&output_path).expect("Failed to read snapshot");

        // Should have enum definitions (enums used as parameter/return types are collected)
        assert!(
            content.contains("enum Status"),
            "Should have Status enum. Content: {}",
            content
        );
        assert!(
            content.contains("enum Priority"),
            "Should have Priority enum. Content: {}",
            content
        );
        // Should have enum values
        assert!(content.contains("Active"), "Should have Active enum member");
        assert!(content.contains("Low"), "Should have Low enum member");

        // Cleanup
        let _ = fs::remove_dir_all(&temp_dir);
        let _ = fs::remove_file(&output_path);
    }

    #[test]
    fn test_snapshot_preserves_class_extends_name() {
        // Test that snapshot preserves the actual class name in extends clause
        use std::sync::atomic::{AtomicUsize, Ordering};
        static COUNTER: AtomicUsize = AtomicUsize::new(0);

        let counter = COUNTER.fetch_add(1, Ordering::SeqCst);
        let temp_dir = std::env::temp_dir().join(format!("tenet_extends_test_{}", counter));
        let _ = fs::create_dir_all(&temp_dir);

        // Create a worker with custom base class
        let worker_content = r#"
import { DurableObject } from "cloudflare:workers";

class BaseDO extends DurableObject {
    async ping(): Promise<string> {
        return "pong";
    }
}

export class MyDO extends BaseDO {
    async doWork(): Promise<void> {}
}
"#;
        fs::write(temp_dir.join("worker.ts"), worker_content).unwrap();

        let output_path = temp_snapshot_path("snapshot_extends");

        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "snapshot",
                "--dir",
                temp_dir.to_str().unwrap(),
                "--out",
                output_path.to_str().unwrap(),
            ])
            .output()
            .expect("Failed to run tenet snapshot");

        assert!(
            output.status.success(),
            "snapshot command should succeed. stderr: {}",
            String::from_utf8_lossy(&output.stderr)
        );

        let content = fs::read_to_string(&output_path).expect("Failed to read snapshot");

        // Should have BaseDO extending DurableObject
        assert!(
            content.contains("class BaseDO extends DurableObject"),
            "Should have BaseDO extends DurableObject. Content: {}",
            content
        );

        // Cleanup
        let _ = fs::remove_dir_all(&temp_dir);
        let _ = fs::remove_file(&output_path);
    }

    #[test]
    fn test_snapshot_zod_schema_with_checker() {
        let output_path = temp_snapshot_path("snapshot_zod_tsrs");

        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "snapshot",
                "--dir",
                "tests/fixtures/zod_schema/base",
                "--out",
                output_path.to_str().unwrap(),
            ])
            .output()
            .expect("Failed to run tenet snapshot");

        assert!(
            output.status.success(),
            "snapshot command should succeed. stderr: {}",
            String::from_utf8_lossy(&output.stderr)
        );

        let content = fs::read_to_string(&output_path).expect("Failed to read snapshot");

        // Should have the class
        assert!(
            content.contains("class MyDurableObject"),
            "Should have MyDurableObject class"
        );

        // Should have the methods
        assert!(
            content.contains("createUser"),
            "Should have createUser method"
        );
        assert!(
            content.contains("updateConfig"),
            "Should have updateConfig method"
        );

        // User type from base fixture: { id: string; name: string; email: string }
        assert!(
            content.contains("type User =") && content.contains("id: string"),
            "User type alias should be resolved to structural form with 'id: string'. Content:\n{}",
            content
        );
        assert!(
            content.contains("name: string"),
            "User type should have 'name: string' property. Content:\n{}",
            content
        );
        assert!(
            content.contains("email: string"),
            "User type should have 'email: string' property. Content:\n{}",
            content
        );

        // Config type from base fixture: { apiKey: string; debug: boolean }
        assert!(
            content.contains("type Config =") && content.contains("apiKey: string"),
            "Config type alias should be resolved to structural form with 'apiKey: string'. Content:\n{}",
            content
        );
        assert!(
            content.contains("debug: boolean"),
            "Config type should have 'debug: boolean' property. Content:\n{}",
            content
        );

        // The z.infer syntax should NOT appear in the resolved output
        assert!(
            !content.contains("z.infer"),
            "Resolved output should NOT contain 'z.infer'. Content:\n{}",
            content
        );

        // Method signatures should use the type alias names (not expanded inline)
        assert!(
            content.contains("input: User"),
            "Method parameters should use type alias 'User', not inline expansion. Content:\n{}",
            content
        );
        assert!(
            content.contains("config: Config"),
            "Method parameters should use type alias 'Config', not inline expansion. Content:\n{}",
            content
        );

        // Cleanup
        let _ = fs::remove_file(&output_path);
    }

    #[test]
    fn test_snapshot_zod_schema_resolves_types() {
        let output_path = temp_snapshot_path("snapshot_zod_resolved");

        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "snapshot",
                "--dir",
                "tests/fixtures/zod_schema/base",
                "--out",
                output_path.to_str().unwrap(),
            ])
            .output()
            .expect("Failed to run tenet snapshot");

        assert!(
            output.status.success(),
            "snapshot command should succeed. stderr: {}",
            String::from_utf8_lossy(&output.stderr)
        );

        let content = fs::read_to_string(&output_path).expect("Failed to read snapshot");

        // Should have the class and methods
        assert!(
            content.contains("class MyDurableObject"),
            "Should have MyDurableObject class"
        );
        assert!(
            content.contains("createUser"),
            "Should have createUser method"
        );
        assert!(
            content.contains("updateConfig"),
            "Should have updateConfig method"
        );

        assert!(
            !content.contains("z.infer"),
            "tsrs should resolve z.infer to concrete types. Content:\n{}",
            content
        );

        // Should have resolved User type with concrete fields
        assert!(
            content.contains("id: string") || content.contains("id: string;"),
            "User type should have id field resolved. Content:\n{}",
            content
        );

        // Cleanup
        let _ = fs::remove_file(&output_path);
    }

    #[test]
    fn test_snapshot_utility_types_with_checker() {
        // Hovering over the property name should evaluate Parameters<Canvas["addShape"]>[0]
        // rather than expose the generic utility type's declaration.

        let output_path = temp_snapshot_path("snapshot_utility_types");

        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "snapshot",
                "--dir",
                "tests/fixtures/utility_types/base",
                "--out",
                output_path.to_str().unwrap(),
                "--allow-unresolved",
            ])
            .output()
            .expect("Failed to run tenet snapshot");

        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success(),
            "snapshot command should succeed. stderr: {}",
            stderr
        );

        let content = fs::read_to_string(&output_path).expect("Failed to read snapshot");

        assert!(
            content.contains("CanvasDO"),
            "Should have CanvasDO class. Content:\n{}",
            content
        );

        assert!(
            content.contains("CanvasOptions"),
            "Should have CanvasOptions interface. Content:\n{}",
            content
        );

        assert!(
            content.contains("ShapeParam"),
            "Should resolve Parameters<Canvas[\"addShape\"]>[0][] to ShapeParam[]. Content:\n{}",
            content
        );

        assert!(
            content.contains("CanvasSize"),
            "Should resolve Parameters<Canvas[\"resize\"]>[0] to CanvasSize. Content:\n{}",
            content
        );

        // The raw utility type expressions should NOT appear in the output
        // (they should be resolved to concrete types)
        assert!(
            !content.contains("Parameters<Canvas"),
            "Should not have unresolved Parameters<Canvas[...]> in output. Content:\n{}",
            content
        );

        // Cleanup
        let _ = fs::remove_file(&output_path);
    }

    #[test]
    fn test_snapshot_omit_pick_utility_types_with_checker() {
        // Test that Omit<T, K> and Pick<T, K> utility types are expanded
        // when the first type argument can be resolved to an object type.

        let output_path = temp_snapshot_path("snapshot_omit_pick");

        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "snapshot",
                "--dir",
                "tests/fixtures/utility_types_omit_pick/base",
                "--out",
                output_path.to_str().unwrap(),
                "--allow-unresolved",
            ])
            .output()
            .expect("Failed to run tenet snapshot");

        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success(),
            "snapshot command should succeed. stderr: {}",
            stderr
        );

        let content = fs::read_to_string(&output_path).expect("Failed to read snapshot");

        assert!(
            content.contains("ReportDO"),
            "Should have ReportDO class. Content:\n{}",
            content
        );

        // SafeExportOptions should be expanded to an object type without 'path',
        // not remain as Omit<ExportOptions, "path">.
        assert!(
            !content.contains("Omit<ExportOptions"),
            "Omit<ExportOptions, ...> should be expanded, not left as utility type. Content:\n{}",
            content
        );

        assert!(
            content.contains("scale?:") || content.contains("scale :"),
            "SafeExportOptions should have scale property. Content:\n{}",
            content
        );

        // Pick<UserInfo, ...> should also be expanded
        assert!(
            !content.contains("Pick<UserInfo"),
            "Pick<UserInfo, ...> should be expanded, not left as utility type. Content:\n{}",
            content
        );

        // Method return type inference test:
        // exportReport has no explicit return type, should be inferred by tsrs
        assert!(
            content.contains("exportReport") && content.contains("Promise<"),
            "exportReport should have inferred Promise return type. Content:\n{}",
            content
        );

        // exportReport returns { success, data }, so its inferred type should be
        // Promise<{ success: boolean; data: Uint8Array }>, never Promise<void>.
        let export_line = content.lines().find(|l| l.contains("exportReport"));
        if let Some(line) = export_line {
            assert!(
                !line.contains("Promise<void>"),
                "exportReport should not return Promise<void>, it returns an object. Line: {}",
                line
            );
        }

        // Cleanup
        let _ = fs::remove_file(&output_path);
    }

    #[test]
    fn test_snapshot_preserves_partial_record_utility_types() {
        // Partial, Required, Readonly and Record must stay as written; expanding them once
        // produced `Partial<VisitRecord> -> { [key: unknown]: unknown; [P]: keyof T; ... }`.

        let output_path = temp_snapshot_path("snapshot_preserve_utility");

        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "snapshot",
                "--dir",
                "tests/fixtures/utility_types_preserve/base",
                "--out",
                output_path.to_str().unwrap(),
                "--allow-unresolved",
            ])
            .output()
            .expect("Failed to run tenet snapshot");

        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success(),
            "snapshot command should succeed. stderr: {}",
            stderr
        );

        let content = fs::read_to_string(&output_path).expect("Failed to read snapshot");

        // Should have the DataStoreDO class
        assert!(
            content.contains("DataStoreDO"),
            "Should have DataStoreDO class. Content:\n{}",
            content
        );

        assert!(
            content.contains("Partial<VisitRecord>"),
            "Partial<VisitRecord> should be preserved, not expanded. Content:\n{}",
            content
        );

        assert!(
            content.contains("Required<UserSettings>"),
            "Required<UserSettings> should be preserved, not expanded. Content:\n{}",
            content
        );

        assert!(
            content.contains("Readonly<ScalingConfig>"),
            "Readonly<ScalingConfig> should be preserved, not expanded. Content:\n{}",
            content
        );

        assert!(
            content.contains("Record<string, number>"),
            "Record<string, number> should be preserved, not expanded. Content:\n{}",
            content
        );

        assert!(
            content.contains("Record<string, boolean>"),
            "Record<string, boolean> should be preserved, not expanded. Content:\n{}",
            content
        );

        // Should NOT contain malformed utility type expansion patterns
        // These are signs of tsrs returning the type definition instead of expansion
        assert!(
            !content.contains("[P]:"),
            "Should not contain [P]: pattern (malformed utility type). Content:\n{}",
            content
        );
        assert!(
            !content.contains("[key: unknown]"),
            "Should not contain [key: unknown] pattern (malformed utility type). Content:\n{}",
            content
        );
        assert!(
            !content.contains("keyof T"),
            "Should not contain 'keyof T' pattern (malformed utility type). Content:\n{}",
            content
        );

        // Cleanup
        let _ = fs::remove_file(&output_path);
    }

    #[test]
    fn test_snapshot_includes_cloudflare_workers_import() {
        // Test that snapshot includes the cloudflare:workers import
        let output_path = temp_snapshot_path("snapshot_import");

        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "snapshot",
                "--dir",
                "tests/fixtures/no_changes/base",
                "--out",
                output_path.to_str().unwrap(),
            ])
            .output()
            .expect("Failed to run tenet snapshot");

        assert!(output.status.success(), "snapshot command should succeed");

        let content = fs::read_to_string(&output_path).expect("Failed to read snapshot");

        // Should have the cloudflare:workers import
        assert!(
            content.contains("import { DurableObject") || content.contains("import {DurableObject"),
            "Should have DurableObject import. Content: {}",
            content
        );
        assert!(
            content.contains("from \"cloudflare:workers\""),
            "Should import from cloudflare:workers"
        );

        // Cleanup
        let _ = fs::remove_file(&output_path);
    }

    #[test]
    fn test_compare_snapshot_vs_directory() {
        // Test comparing a snapshot against a directory
        let snapshot_path = temp_snapshot_path("compare_snapshot_dir");

        // First, snapshot the base version
        let snapshot_output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "snapshot",
                "--dir",
                "tests/fixtures/method_removed/base",
                "--out",
                snapshot_path.to_str().unwrap(),
            ])
            .output()
            .expect("Failed to run tenet snapshot");

        assert!(
            snapshot_output.status.success(),
            "snapshot should succeed. stderr: {}",
            String::from_utf8_lossy(&snapshot_output.stderr)
        );

        // Then compare snapshot vs head directory
        let compare_output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "--base",
                snapshot_path.to_str().unwrap(),
                "--head",
                "tests/fixtures/method_removed/head",
                "--format",
                "json",
            ])
            .output()
            .expect("Failed to run tenet compare");

        let stdout = String::from_utf8_lossy(&compare_output.stdout);

        // Should exit with code 1 (breaking changes found)
        assert_eq!(
            compare_output.status.code(),
            Some(1),
            "compare should find breaking changes. stdout: {}",
            stdout
        );

        // Parse JSON output
        let result: serde_json::Value =
            serde_json::from_str(&stdout).expect("Should be valid JSON");

        // Should have breaking changes
        assert!(
            result["breaking_changes"]
                .as_array()
                .map_or(false, |a| !a.is_empty()),
            "Should have breaking changes. Got: {}",
            stdout
        );

        // Cleanup
        let _ = fs::remove_file(&snapshot_path);
    }

    #[test]
    fn test_compare_snapshot_vs_snapshot() {
        // Test comparing two snapshots
        let base_snapshot = temp_snapshot_path("compare_snap_snap_base");
        let head_snapshot = temp_snapshot_path("compare_snap_snap_head");

        // Dump base version
        let snapshot_base = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "snapshot",
                "--dir",
                "tests/fixtures/method_removed/base",
                "--out",
                base_snapshot.to_str().unwrap(),
            ])
            .output()
            .expect("Failed to run tenet snapshot (base)");

        assert!(snapshot_base.status.success());

        // Dump head version
        let snapshot_head = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "snapshot",
                "--dir",
                "tests/fixtures/method_removed/head",
                "--out",
                head_snapshot.to_str().unwrap(),
            ])
            .output()
            .expect("Failed to run tenet snapshot (head)");

        assert!(snapshot_head.status.success());

        // Compare snapshots
        let compare_output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "--base",
                base_snapshot.to_str().unwrap(),
                "--head",
                head_snapshot.to_str().unwrap(),
                "--format",
                "json",
            ])
            .output()
            .expect("Failed to run tenet compare");

        let stdout = String::from_utf8_lossy(&compare_output.stdout);

        // Should exit with code 1 (breaking changes found)
        assert_eq!(
            compare_output.status.code(),
            Some(1),
            "compare should find breaking changes. stdout: {}",
            stdout
        );

        // Parse JSON and verify the breaking change
        let result: serde_json::Value =
            serde_json::from_str(&stdout).expect("Should be valid JSON");
        let changes = result["breaking_changes"]
            .as_array()
            .expect("Should have breaking_changes array");

        // Should detect method removal (type can be "MethodRemoved" or "method_removed" depending on serialization)
        let has_method_removed = changes.iter().any(|c| {
            let type_match = c["type"].as_str() == Some("method_removed")
                || c["type"].as_str() == Some("MethodRemoved");
            let method_match = c["method_name"].as_str() == Some("handleMessage");
            type_match && method_match
        });

        assert!(
            has_method_removed,
            "Should detect handleMessage method removal. Changes: {:?}",
            changes
        );

        // Cleanup
        let _ = fs::remove_file(&base_snapshot);
        let _ = fs::remove_file(&head_snapshot);
    }

    #[test]
    fn test_compare_no_breaking_changes() {
        // Test comparing identical versions
        let snapshot_path = temp_snapshot_path("compare_no_changes");

        // Dump a version
        let snapshot_output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "snapshot",
                "--dir",
                "tests/fixtures/no_changes/base",
                "--out",
                snapshot_path.to_str().unwrap(),
            ])
            .output()
            .expect("Failed to run tenet snapshot");

        assert!(snapshot_output.status.success());

        // Compare snapshot vs same directory (head is identical to base)
        let compare_output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "--base",
                snapshot_path.to_str().unwrap(),
                "--head",
                "tests/fixtures/no_changes/head",
                "--format",
                "json",
            ])
            .output()
            .expect("Failed to run tenet compare");

        let stdout = String::from_utf8_lossy(&compare_output.stdout);

        // Should exit with code 0 (no breaking changes)
        assert_eq!(
            compare_output.status.code(),
            Some(0),
            "compare should find no breaking changes. stdout: {}",
            stdout
        );

        // Cleanup
        let _ = fs::remove_file(&snapshot_path);
    }

    #[test]
    fn test_compare_type_definition_breaking_changes() {
        // Test that comparing two snapshots detects breaking changes in type definitions
        use std::sync::atomic::{AtomicUsize, Ordering};
        static COUNTER: AtomicUsize = AtomicUsize::new(0);

        let counter = COUNTER.fetch_add(1, Ordering::SeqCst);
        let temp_dir = std::env::temp_dir().join(format!("tenet_type_def_test_{}", counter));
        let _ = fs::create_dir_all(&temp_dir);

        // Create base snapshot content (with interface)
        let base_snapshot = temp_dir.join("base.d.ts");
        let base_content = r#"/**
 * Tenet API Snapshot
 * @generated 2026-01-10T12:00:00Z
 */

import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

export interface UserData {
    id: string;
    name: string;
}

export declare class UserDO extends DurableObject {
    getUser(id: string): Promise<UserData>;
}
"#;
        fs::write(&base_snapshot, base_content).expect("Failed to write base snapshot");

        // Create head snapshot content (with added required property to interface)
        let head_snapshot = temp_dir.join("head.d.ts");
        let head_content = r#"/**
 * Tenet API Snapshot
 * @generated 2026-01-10T12:00:00Z
 */

import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

export interface UserData {
    id: string;
    name: string;
    breakingProp: number;
}

export declare class UserDO extends DurableObject {
    getUser(id: string): Promise<UserData>;
}
"#;
        fs::write(&head_snapshot, head_content).expect("Failed to write head snapshot");

        // Compare snapshots
        let compare_output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "--base",
                base_snapshot.to_str().unwrap(),
                "--head",
                head_snapshot.to_str().unwrap(),
                "--format",
                "json",
            ])
            .output()
            .expect("Failed to run tenet compare");

        let stdout = String::from_utf8_lossy(&compare_output.stdout);

        // Should exit with code 1 (breaking changes found)
        assert_eq!(
            compare_output.status.code(),
            Some(1),
            "compare should find breaking changes in type definitions. stdout: {}",
            stdout
        );

        // Parse JSON and verify the breaking change
        let result: serde_json::Value =
            serde_json::from_str(&stdout).expect("Should be valid JSON");
        let changes = result["breaking_changes"]
            .as_array()
            .expect("Should have breaking_changes array");

        // Should detect the added required property
        let has_property_added = changes.iter().any(|c| {
            let type_match = c["type"].as_str() == Some("TypeDefinitionPropertyAdded");
            let type_name_match = c["type_name"].as_str() == Some("UserData");
            let prop_name_match = c["property_name"].as_str() == Some("breakingProp");
            type_match && type_name_match && prop_name_match
        });

        assert!(
            has_property_added,
            "Should detect breakingProp property addition to UserData interface. Changes: {:?}",
            changes
        );

        // Cleanup
        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_compare_enum_member_removed() {
        // Test that comparing two snapshots detects removed enum members
        use std::sync::atomic::{AtomicUsize, Ordering};
        static COUNTER: AtomicUsize = AtomicUsize::new(0);

        let counter = COUNTER.fetch_add(1, Ordering::SeqCst);
        let temp_dir = std::env::temp_dir().join(format!("tenet_enum_test_{}", counter));
        let _ = fs::create_dir_all(&temp_dir);

        // Create base snapshot content (with enum)
        let base_snapshot = temp_dir.join("base.d.ts");
        let base_content = r#"/**
 * Tenet API Snapshot
 * @generated 2026-01-10T12:00:00Z
 */

import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

export enum Status {
    Active = "active",
    Inactive = "inactive",
    Pending = "pending",
}

export declare class StatusDO extends DurableObject {
    getStatus(): Promise<Status>;
}
"#;
        fs::write(&base_snapshot, base_content).expect("Failed to write base snapshot");

        // Create head snapshot content (with removed enum member)
        let head_snapshot = temp_dir.join("head.d.ts");
        let head_content = r#"/**
 * Tenet API Snapshot
 * @generated 2026-01-10T12:00:00Z
 */

import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

export enum Status {
    Active = "active",
    Inactive = "inactive",
}

export declare class StatusDO extends DurableObject {
    getStatus(): Promise<Status>;
}
"#;
        fs::write(&head_snapshot, head_content).expect("Failed to write head snapshot");

        // Compare snapshots
        let compare_output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "--base",
                base_snapshot.to_str().unwrap(),
                "--head",
                head_snapshot.to_str().unwrap(),
                "--format",
                "json",
            ])
            .output()
            .expect("Failed to run tenet compare");

        let stdout = String::from_utf8_lossy(&compare_output.stdout);

        // Should exit with code 1 (breaking changes found)
        assert_eq!(
            compare_output.status.code(),
            Some(1),
            "compare should find breaking changes in enums. stdout: {}",
            stdout
        );

        // Parse JSON and verify the breaking change
        let result: serde_json::Value =
            serde_json::from_str(&stdout).expect("Should be valid JSON");
        let changes = result["breaking_changes"]
            .as_array()
            .expect("Should have breaking_changes array");

        // Should detect the removed enum member
        let has_enum_member_removed = changes.iter().any(|c| {
            let type_match = c["type"].as_str() == Some("EnumMemberRemoved");
            let enum_name_match = c["enum_name"].as_str() == Some("Status");
            let member_name_match = c["member_name"].as_str() == Some("Pending");
            type_match && enum_name_match && member_name_match
        });

        assert!(
            has_enum_member_removed,
            "Should detect Pending enum member removal from Status enum. Changes: {:?}",
            changes
        );

        // Cleanup
        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_backward_compatible_cli() {
        // Test that the original CLI syntax still works
        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "--base",
                "tests/fixtures/method_removed/base",
                "--head",
                "tests/fixtures/method_removed/head",
                "--format",
                "json",
            ])
            .output()
            .expect("Failed to run tenet with root flags");

        let stdout = String::from_utf8_lossy(&output.stdout);

        // Should exit with code 1 (breaking changes found)
        assert_eq!(
            output.status.code(),
            Some(1),
            "Original CLI syntax should work. stdout: {}",
            stdout
        );

        // Should have JSON output with breaking changes
        let result: serde_json::Value =
            serde_json::from_str(&stdout).expect("Should be valid JSON");
        assert!(
            result["breaking_changes"]
                .as_array()
                .map_or(false, |a| !a.is_empty()),
            "Should have breaking changes"
        );
    }

    #[test]
    fn test_snapshot_allow_unresolved() {
        // Test the --allow-unresolved flag
        // Create a simple fixture that would normally fail type resolution
        use std::sync::atomic::{AtomicUsize, Ordering};
        static COUNTER: AtomicUsize = AtomicUsize::new(0);

        let counter = COUNTER.fetch_add(1, Ordering::SeqCst);
        let temp_dir = std::env::temp_dir().join(format!("tenet_unresolved_test_{}", counter));
        let _ = fs::create_dir_all(&temp_dir);

        // Create a file with an unresolved type reference
        let worker_content = r#"
import { DurableObject } from "cloudflare:workers";
import { SomeExternalType } from "some-nonexistent-package";

export class MyDO extends DurableObject {
    async process(data: SomeExternalType): Promise<void> {}
}
"#;
        fs::write(temp_dir.join("worker.ts"), worker_content).unwrap();

        let output_path = temp_snapshot_path("allow_unresolved");

        // Without --allow-unresolved, it should fail (or emit unknown)
        // With --allow-unresolved, it should succeed
        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "snapshot",
                "--dir",
                temp_dir.to_str().unwrap(),
                "--out",
                output_path.to_str().unwrap(),
                "--allow-unresolved",
            ])
            .output()
            .expect("Failed to run tenet snapshot");

        // Should succeed with --allow-unresolved
        assert!(
            output.status.success(),
            "snapshot with --allow-unresolved should succeed. stderr: {}",
            String::from_utf8_lossy(&output.stderr)
        );

        // Cleanup
        let _ = fs::remove_dir_all(&temp_dir);
        let _ = fs::remove_file(&output_path);
    }

    // =========================================================================
    // Fixture-based snapshot comparison tests
    // =========================================================================

    /// Helper to compare two snapshot fixtures
    fn compare_snapshot_fixtures(fixture_name: &str) -> serde_json::Value {
        let base_path = format!("tests/fixtures/{}/base/api.d.ts", fixture_name);
        let head_path = format!("tests/fixtures/{}/head/api.d.ts", fixture_name);

        let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
            .args([
                "--base", &base_path, "--head", &head_path, "--format", "json",
            ])
            .output()
            .expect("Failed to run tenet");

        let stdout = String::from_utf8_lossy(&output.stdout);
        serde_json::from_str(&stdout).expect(&format!(
            "Should be valid JSON for fixture {}. stdout: {}",
            fixture_name, stdout
        ))
    }

    #[test]
    fn test_snapshot_interface_property_added() {
        let result = compare_snapshot_fixtures("snapshot_interface_property_added");
        let changes = result["breaking_changes"].as_array().unwrap();

        assert_eq!(changes.len(), 1, "Should have 1 breaking change");

        let change = &changes[0];
        assert_eq!(change["type"], "TypeDefinitionPropertyAdded");
        assert_eq!(change["type_name"], "UserData");
        assert_eq!(change["property_name"], "email");
    }

    #[test]
    fn test_snapshot_interface_property_removed() {
        let result = compare_snapshot_fixtures("snapshot_interface_property_removed");
        let changes = result["breaking_changes"].as_array().unwrap();

        assert_eq!(changes.len(), 1, "Should have 1 breaking change");

        let change = &changes[0];
        assert_eq!(change["type"], "TypeDefinitionPropertyRemoved");
        assert_eq!(change["type_name"], "Config");
        assert_eq!(change["property_name"], "timeout");
    }

    #[test]
    fn test_snapshot_interface_property_type_changed() {
        let result = compare_snapshot_fixtures("snapshot_interface_property_type_changed");
        let changes = result["breaking_changes"].as_array().unwrap();

        assert_eq!(changes.len(), 1, "Should have 1 breaking change");

        let change = &changes[0];
        assert_eq!(change["type"], "TypeDefinitionPropertyTypeChanged");
        assert_eq!(change["type_name"], "Options");
        assert_eq!(change["property_name"], "retries");
        assert_eq!(change["old_type"], "number");
        assert_eq!(change["new_type"], "string");
    }

    #[test]
    fn test_snapshot_enum_member_removed_fixture() {
        let result = compare_snapshot_fixtures("snapshot_enum_member_removed");
        let changes = result["breaking_changes"].as_array().unwrap();

        assert_eq!(changes.len(), 1, "Should have 1 breaking change");

        let change = &changes[0];
        assert_eq!(change["type"], "EnumMemberRemoved");
        assert_eq!(change["enum_name"], "Status");
        assert_eq!(change["member_name"], "Pending");
    }

    #[test]
    fn test_snapshot_enum_value_changed() {
        let result = compare_snapshot_fixtures("snapshot_enum_value_changed");
        let changes = result["breaking_changes"].as_array().unwrap();

        // All three values changed
        assert_eq!(
            changes.len(),
            3,
            "Should have 3 breaking changes (all values shifted)"
        );

        // Verify all are EnumMemberValueChanged
        for change in changes {
            assert_eq!(change["type"], "EnumMemberValueChanged");
            assert_eq!(change["enum_name"], "Priority");
        }
    }

    #[test]
    fn test_snapshot_type_alias_property_added() {
        let result = compare_snapshot_fixtures("snapshot_type_alias_property_added");
        let changes = result["breaking_changes"].as_array().unwrap();

        assert_eq!(changes.len(), 1, "Should have 1 breaking change");

        let change = &changes[0];
        assert_eq!(change["type"], "TypeDefinitionPropertyAdded");
        assert_eq!(change["type_name"], "Payload");
        assert_eq!(change["property_name"], "timestamp");
    }

    #[test]
    fn test_snapshot_class_inheritance() {
        // Test that class inheritance chain is properly handled in snapshots
        // BaseDO -> UserDO -> AdminDO
        // Adding a method to BaseDO should not be breaking (new methods are OK)
        let result = compare_snapshot_fixtures("snapshot_class_inheritance");
        let changes = result["breaking_changes"].as_array().unwrap();

        // No breaking changes - adding a new method is not breaking
        assert_eq!(
            changes.len(),
            0,
            "Adding a method to base class should not be breaking. Changes: {:?}",
            changes
        );

        // Note: In snapshot mode, only classes directly extending DurableObject/WorkerEntrypoint
        // are tracked. Transitive inheritance (UserDO extends BaseDO extends DurableObject)
        // requires source code analysis. This is a known limitation of snapshot comparison.
        let summary = &result["summary"];
        assert!(
            summary["classes_checked"].as_u64().unwrap() >= 1,
            "Should check at least the base class"
        );
    }

    #[test]
    fn test_snapshot_class_inheritance_breaking() {
        // Test that removing a method from a base class is detected as breaking
        // BaseDO -> UserDO, removing healthCheck() from BaseDO
        let result = compare_snapshot_fixtures("snapshot_class_inheritance_breaking");
        let changes = result["breaking_changes"].as_array().unwrap();

        assert_eq!(changes.len(), 1, "Should have 1 breaking change");

        let change = &changes[0];
        assert_eq!(change["type"], "MethodRemoved");
        assert_eq!(change["class_name"], "BaseDO");
        assert_eq!(change["method_name"], "healthCheck");
    }
}

fn assert_empty_analysis_error(output: std::process::Output, message: &str) {
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(2), "{stderr}");
    assert!(stderr.contains(message), "{stderr}");
    assert!(output.stdout.is_empty());
}

#[test]
fn rejects_source_directories_without_rpc_classes() {
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args([
            "--base",
            "tests/fixtures/monorepo_basic/base/packages/shared/src",
            "--head",
            "tests/fixtures/monorepo_basic/head/packages/shared/src",
        ])
        .output()
        .unwrap();

    assert_empty_analysis_error(output, "No RPC classes");
}

// =============================================================================
// Ignore Patterns Tests
// =============================================================================

#[test]
fn test_ignore_patterns_no_ignore() {
    // Without ignore patterns, should detect all breaking changes including test files and generated files
    let base_dir = PathBuf::from("tests/fixtures/ignore_patterns/base");
    let head_dir = PathBuf::from("tests/fixtures/ignore_patterns/head");

    let base_classes = extract_classes(&base_dir);
    let head_classes = extract_classes(&head_dir);
    let changes = compare_classes(&base_classes, &head_classes);

    // Should find breaking changes in:
    // 1. MainWorker (index.ts) - parameter added
    // 2. TestWorker (index.test.ts) - parameter added
    // 3. GeneratedWorker (generated/types.ts) - parameter added
    assert_eq!(
        changes.len(),
        3,
        "Should detect 3 breaking changes (main, test, generated). Found: {:?}",
        changes
            .iter()
            .map(|c| (c.class_name(), c.method_name()))
            .collect::<Vec<_>>()
    );

    // Verify we have changes in all three classes
    let has_main = changes.iter().any(|c| c.class_name() == "MainWorker");
    let has_test = changes.iter().any(|c| c.class_name() == "TestWorker");
    let has_generated = changes.iter().any(|c| c.class_name() == "GeneratedWorker");

    assert!(has_main, "Should detect breaking change in MainWorker");
    assert!(has_test, "Should detect breaking change in TestWorker");
    assert!(
        has_generated,
        "Should detect breaking change in GeneratedWorker"
    );
}

#[test]
fn test_ignore_patterns_ignore_test_files() {
    // With --ignore "**/*.test.ts", should skip test files
    let base_dir = PathBuf::from("tests/fixtures/ignore_patterns/base");
    let head_dir = PathBuf::from("tests/fixtures/ignore_patterns/head");

    // Helper to extract classes with ignore patterns
    let extract_with_ignore = |dir: &PathBuf, ignore: &[String]| -> Vec<ClassDefinition> {
        let files =
            discover_typescript_files_with_ignore(dir, ignore).expect("Failed to discover files");
        let mut registry = TypeRegistry::with_checker(dir, None, &Checker::default())
            .expect("Failed to create TypeRegistry");
        let mut all_classes = Vec::new();

        for file_path in &files {
            let parsed_file = read_file(file_path, dir).expect("Failed to read file");
            let allocator = Allocator::default();
            let parse_result = parse_typescript(&parsed_file.source, file_path, &allocator)
                .expect("Failed to parse TypeScript");
            let mut extractor =
                TypeExtractor::new(parsed_file.relative_path.clone(), &mut registry);
            extractor.visit_program(&parse_result.program);
        }

        for file_path in &files {
            let parsed_file = read_file(file_path, dir).expect("Failed to read file");
            let allocator = Allocator::default();
            let parse_result = parse_typescript(&parsed_file.source, file_path, &allocator)
                .expect("Failed to parse TypeScript");
            let mut extractor =
                TypeExtractor::new(parsed_file.relative_path.clone(), &mut registry);
            extractor.visit_program(&parse_result.program);
            all_classes.extend(extractor.classes);
        }

        all_classes
    };

    let ignore_patterns = vec!["**/*.test.ts".to_string()];
    let base_classes = extract_with_ignore(&base_dir, &ignore_patterns);
    let head_classes = extract_with_ignore(&head_dir, &ignore_patterns);
    let changes = compare_classes(&base_classes, &head_classes);

    // Should find breaking changes in:
    // 1. MainWorker (index.ts) - parameter added
    // 2. GeneratedWorker (generated/types.ts) - parameter added
    // But NOT TestWorker (ignored)
    assert_eq!(
        changes.len(),
        2,
        "Should detect 2 breaking changes (main, generated) but not test. Found: {:?}",
        changes
            .iter()
            .map(|c| (c.class_name(), c.method_name()))
            .collect::<Vec<_>>()
    );

    let has_test = changes.iter().any(|c| c.class_name() == "TestWorker");
    assert!(
        !has_test,
        "Should NOT detect TestWorker (test file ignored)"
    );
}

#[test]
fn test_ignore_patterns_ignore_generated_dir() {
    // With --ignore "**/generated/**", should skip generated directory
    let base_dir = PathBuf::from("tests/fixtures/ignore_patterns/base");
    let head_dir = PathBuf::from("tests/fixtures/ignore_patterns/head");

    let extract_with_ignore = |dir: &PathBuf, ignore: &[String]| -> Vec<ClassDefinition> {
        let files =
            discover_typescript_files_with_ignore(dir, ignore).expect("Failed to discover files");
        let mut registry = TypeRegistry::with_checker(dir, None, &Checker::default())
            .expect("Failed to create TypeRegistry");
        let mut all_classes = Vec::new();

        for file_path in &files {
            let parsed_file = read_file(file_path, dir).expect("Failed to read file");
            let allocator = Allocator::default();
            let parse_result = parse_typescript(&parsed_file.source, file_path, &allocator)
                .expect("Failed to parse TypeScript");
            let mut extractor =
                TypeExtractor::new(parsed_file.relative_path.clone(), &mut registry);
            extractor.visit_program(&parse_result.program);
        }

        for file_path in &files {
            let parsed_file = read_file(file_path, dir).expect("Failed to read file");
            let allocator = Allocator::default();
            let parse_result = parse_typescript(&parsed_file.source, file_path, &allocator)
                .expect("Failed to parse TypeScript");
            let mut extractor =
                TypeExtractor::new(parsed_file.relative_path.clone(), &mut registry);
            extractor.visit_program(&parse_result.program);
            all_classes.extend(extractor.classes);
        }

        all_classes
    };

    let ignore_patterns = vec!["**/generated/**".to_string()];
    let base_classes = extract_with_ignore(&base_dir, &ignore_patterns);
    let head_classes = extract_with_ignore(&head_dir, &ignore_patterns);
    let changes = compare_classes(&base_classes, &head_classes);

    // Should find breaking changes in:
    // 1. MainWorker (index.ts) - parameter added
    // 2. TestWorker (index.test.ts) - parameter added
    // But NOT GeneratedWorker (in generated/ directory)
    assert_eq!(
        changes.len(),
        2,
        "Should detect 2 breaking changes (main, test) but not generated. Found: {:?}",
        changes
            .iter()
            .map(|c| (c.class_name(), c.method_name()))
            .collect::<Vec<_>>()
    );

    let has_generated = changes.iter().any(|c| c.class_name() == "GeneratedWorker");
    assert!(
        !has_generated,
        "Should NOT detect GeneratedWorker (generated/ ignored)"
    );
}

#[test]
fn test_ignore_patterns_multiple_patterns() {
    // With multiple ignore patterns, should skip both test files and generated directories
    let base_dir = PathBuf::from("tests/fixtures/ignore_patterns/base");
    let head_dir = PathBuf::from("tests/fixtures/ignore_patterns/head");

    let extract_with_ignore = |dir: &PathBuf, ignore: &[String]| -> Vec<ClassDefinition> {
        let files =
            discover_typescript_files_with_ignore(dir, ignore).expect("Failed to discover files");
        let mut registry = TypeRegistry::with_checker(dir, None, &Checker::default())
            .expect("Failed to create TypeRegistry");
        let mut all_classes = Vec::new();

        for file_path in &files {
            let parsed_file = read_file(file_path, dir).expect("Failed to read file");
            let allocator = Allocator::default();
            let parse_result = parse_typescript(&parsed_file.source, file_path, &allocator)
                .expect("Failed to parse TypeScript");
            let mut extractor =
                TypeExtractor::new(parsed_file.relative_path.clone(), &mut registry);
            extractor.visit_program(&parse_result.program);
        }

        for file_path in &files {
            let parsed_file = read_file(file_path, dir).expect("Failed to read file");
            let allocator = Allocator::default();
            let parse_result = parse_typescript(&parsed_file.source, file_path, &allocator)
                .expect("Failed to parse TypeScript");
            let mut extractor =
                TypeExtractor::new(parsed_file.relative_path.clone(), &mut registry);
            extractor.visit_program(&parse_result.program);
            all_classes.extend(extractor.classes);
        }

        all_classes
    };

    let ignore_patterns = vec!["**/*.test.ts".to_string(), "**/generated/**".to_string()];
    let base_classes = extract_with_ignore(&base_dir, &ignore_patterns);
    let head_classes = extract_with_ignore(&head_dir, &ignore_patterns);
    let changes = compare_classes(&base_classes, &head_classes);

    // Should find breaking changes ONLY in:
    // 1. MainWorker (index.ts) - parameter added
    // NOT TestWorker (ignored) or GeneratedWorker (ignored)
    assert_eq!(
        changes.len(),
        1,
        "Should detect only 1 breaking change (main). Found: {:?}",
        changes
            .iter()
            .map(|c| (c.class_name(), c.method_name()))
            .collect::<Vec<_>>()
    );

    let change = &changes[0];
    assert_eq!(change.class_name(), "MainWorker");

    let has_test = changes.iter().any(|c| c.class_name() == "TestWorker");
    let has_generated = changes.iter().any(|c| c.class_name() == "GeneratedWorker");

    assert!(
        !has_test,
        "Should NOT detect TestWorker (test file ignored)"
    );
    assert!(
        !has_generated,
        "Should NOT detect GeneratedWorker (generated/ ignored)"
    );
}

#[test]
fn test_get_by_name_rpc_method_breaking_change() {
    // Test that we can detect breaking changes on an actual RPC method named "getByName"
    // even though we filter out the DO namespace method "getByName".
    //
    // This verifies that:
    // 1. env.USER_SERVICE.getByName(id) is filtered (namespace method)
    // 2. stub.getByName(name) is detected (RPC method)
    // 3. Breaking changes on the RPC method are caught

    use std::path::PathBuf;

    let base_dir = PathBuf::from("tests/fixtures/getByName-rpc-method/base");
    let head_dir = PathBuf::from("tests/fixtures/getByName-rpc-method/head");

    let base_classes = extract_classes(&base_dir);
    let head_classes = extract_classes(&head_dir);

    assert!(!base_classes.is_empty(), "Should extract base classes");
    assert!(!head_classes.is_empty(), "Should extract head classes");

    let changes = compare_classes(&base_classes, &head_classes);

    // Should detect breaking change on getByName method (parameter added)
    assert!(
        !changes.is_empty(),
        "Should detect breaking change on getByName RPC method"
    );

    let get_by_name_change = changes
        .iter()
        .find(|c| c.method_name() == Some("getByName"));

    assert!(
        get_by_name_change.is_some(),
        "Should detect breaking change on getByName method. Found changes: {:?}",
        changes.iter().map(|c| c.method_name()).collect::<Vec<_>>()
    );
}

#[test]
fn test_get_by_name_caller_detection() {
    // Test that caller detection properly distinguishes between:
    // 1. env.USER_SERVICE.getByName(id) - namespace method (should be ignored)
    // 2. Chained: .getByName(id).getByName(name) - second call is RPC method (should be detected)
    //
    // This test uses the CLI with a monorepo fixture that has:
    // - user-service: DO with getByName RPC method (base has 1 param, head has 2 = breaking change)
    // - api-caller: Worker that calls user-service via DO binding
    //
    // The caller detection should:
    // - Ignore the first getByName (namespace method to get stub)
    // - Detect the second getByName (RPC method on the stub)
    // - Report the breaking change with affected call sites

    use std::process::Command;

    let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args([
            "--base",
            "tests/fixtures/getByName-rpc-method/base",
            "--head",
            "tests/fixtures/getByName-rpc-method/head",
            "--format",
            "json",
        ])
        .output()
        .expect("Failed to run tenet CLI");

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);

    // CLI should exit with 1 (breaking changes found)
    assert!(
        output.status.code() == Some(1),
        "CLI should exit with code 1 (breaking changes found). stderr: {}\nstdout: {}",
        stderr,
        stdout
    );

    // Parse the JSON output
    let result: serde_json::Value =
        serde_json::from_str(&stdout).expect(&format!("Failed to parse JSON output: {}", stdout));

    // Check for service binding impacts (DO bindings are included here)
    let impacts = result["service_binding_impacts"]
        .as_array()
        .expect("service_binding_impacts should be an array");

    // Should have at least one impact (breaking change in getByName)
    assert!(
        !impacts.is_empty(),
        "Should have service binding impacts for getByName breaking change. Got result: {}",
        stdout
    );

    // Find the getByName breaking change impact
    let get_by_name_impact = impacts.iter().find(|impact| {
        impact["caller_package"] == "api-caller"
            && impact["breaking_change"]["method_name"] == "getByName"
    });

    assert!(
        get_by_name_impact.is_some(),
        "Should have impact for getByName method. Impacts: {:?}",
        impacts
    );

    let impact = get_by_name_impact.unwrap();

    // Check that affected_call_sites is populated
    let call_sites = impact["affected_call_sites"]
        .as_array()
        .expect("affected_call_sites should be an array");

    // We expect at least 1 call site for getByName (the RPC call, not the namespace call)
    assert!(
        !call_sites.is_empty(),
        "Should have affected call sites for getByName. Found: {:?}",
        call_sites
    );

    // Verify call site details - should be the RPC getByName, not the namespace getByName
    let has_rpc_call = call_sites.iter().any(|site| {
        site["callee_method"].as_str() == Some("getByName")
            && site["binding_name"].as_str() == Some("USER_SERVICE")
    });

    assert!(
        has_rpc_call,
        "Should have call site for getByName RPC method. Call sites: {:?}",
        call_sites
    );
}

// =============================================================================
// tenet.json config file tests
// =============================================================================

#[test]
fn test_config_exclude_via_tenet_json() {
    // Test that tenet.json exclude patterns are applied when running via CLI.
    // The head directory has a tenet.json with: { "exclude": ["**/*.test.ts"] }
    // Without the config, there would be 2 breaking changes (MainWorker + TestWorker).
    // With the config, only MainWorker's breaking change should be detected.
    use std::process::Command;

    let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args([
            "--base",
            "tests/fixtures/config_exclude/base",
            "--head",
            "tests/fixtures/config_exclude/head",
            "--format",
            "json",
        ])
        .output()
        .expect("Failed to run tenet CLI");

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);

    // CLI should exit with 1 (breaking changes found)
    assert_eq!(
        output.status.code(),
        Some(1),
        "CLI should exit with code 1 (breaking changes found). stderr: {}",
        stderr
    );

    // Parse the JSON output
    let result: serde_json::Value =
        serde_json::from_str(&stdout).expect(&format!("Failed to parse JSON output: {}", stdout));

    let changes = result["breaking_changes"]
        .as_array()
        .expect("Should have breaking_changes array");

    // Should only have 1 breaking change (MainWorker), not 2
    // because TestWorker is in a .test.ts file which is excluded by tenet.json
    assert_eq!(
        changes.len(),
        1,
        "Should have 1 breaking change (TestWorker excluded by tenet.json). Got: {:?}",
        changes
    );

    // Verify it's the MainWorker change
    assert_eq!(
        changes[0]["class_name"].as_str(),
        Some("MainWorker"),
        "Breaking change should be in MainWorker, not TestWorker"
    );
}

#[test]
fn test_config_exclude_loads_from_head_dir() {
    // Test that tenet.json is loaded from the head directory.
    // Running against a base that has no tenet.json, with a head that does,
    // should still apply the exclusions from head's tenet.json.
    use tenet::config::load_tenet_config;

    let base_config = load_tenet_config(std::path::Path::new("tests/fixtures/config_exclude/base"));
    let head_config = load_tenet_config(std::path::Path::new("tests/fixtures/config_exclude/head"));

    // Base has no tenet.json
    assert!(
        base_config.exclude.is_none(),
        "Base should have no exclude config"
    );

    // Head has tenet.json with exclude patterns
    assert_eq!(
        head_config.exclude,
        Some(vec!["**/*.test.ts".to_string()]),
        "Head should have exclude patterns from tenet.json"
    );
}

#[test]
fn test_config_exclude_no_config_file() {
    // Test that without a tenet.json, all files are analyzed (no exclusions).
    // Using the existing ignore_patterns fixture which has no tenet.json.
    use std::process::Command;

    let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args([
            "--base",
            "tests/fixtures/ignore_patterns/base",
            "--head",
            "tests/fixtures/ignore_patterns/head",
            "--format",
            "json",
        ])
        .output()
        .expect("Failed to run tenet CLI");

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);

    // CLI should exit with 1 (breaking changes found)
    assert_eq!(
        output.status.code(),
        Some(1),
        "CLI should exit with code 1. stderr: {}",
        stderr
    );

    let result: serde_json::Value =
        serde_json::from_str(&stdout).expect(&format!("Failed to parse JSON output: {}", stdout));

    let changes = result["breaking_changes"]
        .as_array()
        .expect("Should have breaking_changes array");

    // Without tenet.json, all 3 breaking changes should be detected
    assert_eq!(
        changes.len(),
        3,
        "Without tenet.json, should detect all 3 breaking changes. Got: {:?}",
        changes
    );
}

// ============================================================================
// Test: Recursive Types
// ============================================================================

#[test]
fn test_recursive_types_no_breaking_changes() {
    let changes = compare_fixtures("recursive_types");

    assert!(
        changes.is_empty(),
        "Recursive types fixture should produce no breaking changes. Got: {:?}",
        changes
    );
}

#[test]
fn test_snapshot_recursive_types() {
    use std::fs;
    use std::process::Command;

    let output_path = std::env::temp_dir().join("tenet_test_snapshot_recursive_types.d.ts");

    let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args([
            "snapshot",
            "--dir",
            "tests/fixtures/recursive_types/base",
            "--out",
            output_path.to_str().unwrap(),
            "--allow-unresolved",
        ])
        .output()
        .expect("Failed to run tenet snapshot");

    let stderr = String::from_utf8_lossy(&output.stderr);

    assert!(
        output.status.success(),
        "snapshot command should succeed on recursive types. stderr: {}",
        stderr
    );

    // Check that the file was created
    assert!(
        output_path.exists(),
        "Snapshot file should be created at {}",
        output_path.display()
    );

    // Check the content
    let content = fs::read_to_string(&output_path).expect("Failed to read snapshot");

    assert!(
        content.contains("Tenet API Snapshot"),
        "Should have snapshot header"
    );
    assert!(
        content.contains("MyDurableObject"),
        "Should have the class name"
    );
    assert!(
        content.contains("getTree"),
        "Should have the getTree method"
    );
    assert!(
        content.contains("processNode"),
        "Should have the processNode method"
    );
    assert!(
        content.contains("getList"),
        "Should have the getList method"
    );
    assert!(
        content.contains("getJson"),
        "Should have the getJson method"
    );

    // Cleanup
    let _ = fs::remove_file(&output_path);
}

// ============================================================================
// Test: --no-callsite-analysis flag
// ============================================================================

#[test]
fn test_no_callsite_analysis_flag() {
    use std::process::Command;

    // Test that --no-callsite-analysis reports new methods without call site detection
    let base_dir = "tests/fixtures/forwards_compat_no_callsite/base";
    let head_dir = "tests/fixtures/forwards_compat_no_callsite/head";

    // First, run WITHOUT the flag - should have no changes (no call sites)
    let output_without_flag = Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args(["--base", base_dir, "--head", head_dir, "--format", "json"])
        .output()
        .expect("Failed to run tenet");

    assert!(
        output_without_flag.status.success(),
        "tenet should succeed without flag. stderr: {}",
        String::from_utf8_lossy(&output_without_flag.stderr)
    );

    let stdout_without = String::from_utf8_lossy(&output_without_flag.stdout);
    let result_without: serde_json::Value = serde_json::from_str(&stdout_without)
        .expect(&format!("Should be valid JSON. stdout: {}", stdout_without));

    // Without the flag, should have no breaking changes (no call site analysis needed)
    let changes_without = result_without["breaking_changes"].as_array().unwrap();
    assert_eq!(
        changes_without.len(),
        0,
        "Without --no-callsite-analysis, should have no breaking changes"
    );

    // Now run WITH the flag - should report new methods as forwards compat issues
    let output_with_flag = Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args([
            "--base",
            base_dir,
            "--head",
            head_dir,
            "--format",
            "json",
            "--no-callsite-analysis",
        ])
        .output()
        .expect("Failed to run tenet");

    // Exit code 1 is expected when there are compatibility issues
    // Exit code 2 would indicate an error
    assert!(
        output_with_flag.status.code() == Some(1),
        "tenet should exit with code 1 when forwards compat issues found. code: {:?}, stderr: {}",
        output_with_flag.status.code(),
        String::from_utf8_lossy(&output_with_flag.stderr)
    );

    let stdout_with = String::from_utf8_lossy(&output_with_flag.stdout);
    let result_with: serde_json::Value = serde_json::from_str(&stdout_with)
        .expect(&format!("Should be valid JSON. stdout: {}", stdout_with));

    // With the flag, should have forwards_compat_impacts
    let forwards_impacts = result_with["forwards_compat_impacts"].as_array().unwrap();
    assert_eq!(
        forwards_impacts.len(),
        2,
        "With --no-callsite-analysis, should detect 2 new methods. Got: {:?}",
        forwards_impacts
    );

    // Check that both new methods are reported
    let method_names: Vec<&str> = forwards_impacts
        .iter()
        .map(|impact| {
            impact["breaking_change"]["method_name"]
                .as_str()
                .unwrap_or("")
        })
        .collect();

    assert!(
        method_names.contains(&"newMethod"),
        "Should report newMethod as new. Got: {:?}",
        method_names
    );
    assert!(
        method_names.contains(&"brandNewFeature"),
        "Should report brandNewFeature as new. Got: {:?}",
        method_names
    );

    // Should still have zero breaking changes
    let breaking_changes = result_with["breaking_changes"].as_array().unwrap();
    assert_eq!(
        breaking_changes.len(),
        0,
        "Should have no breaking changes (only forwards compat issues)"
    );

    // Check summary
    let summary = &result_with["summary"];
    assert_eq!(summary["forwards_compat_impacts_count"], 2);
    assert_eq!(summary["breaking_changes_count"], 0);
}

// ============================================================================
// Test: type-driven call-site detection through a wrapper factory
// ============================================================================

#[test]
fn test_forwards_compat_typed_stub_wrapped_factory() {
    // The factory hides the stub from the AST heuristic. Only the InventoryRpc
    // receiver type ties the new reportStock call to the INVENTORY binding.
    use std::process::Command;

    let base_dir = "tests/fixtures/forwards_compat_typed_stub/base";
    let head_dir = "tests/fixtures/forwards_compat_typed_stub/head";

    let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args(["--base", base_dir, "--head", head_dir, "--format", "json"])
        .output()
        .expect("Failed to run tenet");

    assert_eq!(
        output.status.code(),
        Some(1),
        "tenet should exit 1 (forwards-compat impact found). stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let stdout = String::from_utf8_lossy(&output.stdout);
    let result: serde_json::Value = serde_json::from_str(&stdout)
        .unwrap_or_else(|_| panic!("Should be valid JSON. stdout: {}", stdout));

    let impacts = result["forwards_compat_impacts"].as_array().unwrap();
    let report_stock = impacts
        .iter()
        .find(|i| i["breaking_change"]["method_name"] == "reportStock")
        .unwrap_or_else(|| {
            panic!(
                "Expected a reportStock forwards-compat impact. Got: {:?}",
                impacts
            )
        });

    assert_eq!(report_stock["binding_name"], "INVENTORY");

    let call_sites = report_stock["affected_call_sites"].as_array().unwrap();
    let site = call_sites
        .iter()
        .find(|s| s["callee_method"] == "reportStock")
        .expect("Expected a reportStock call site");

    assert_eq!(site["binding_name"], "INVENTORY");
    assert_eq!(
        site["stub_source"]["type"], "Typed",
        "Call site must be attributed via TypeScript type information"
    );
    assert_eq!(site["stub_source"]["rpc_interface"], "InventoryRpc");
}

// ============================================================================
// Test: forwards-compat resolves methods inherited from a superclass
// ============================================================================

#[test]
fn test_forwards_compat_inherited_method_not_flagged() {
    // RegionalInventory has an empty body and inherits getData() from Inventory, so
    // only newMethod(), which is new in head, may be reported as missing from base.
    use std::process::Command;

    let base_dir = "tests/fixtures/forwards_compat_inherited_method/base";
    let head_dir = "tests/fixtures/forwards_compat_inherited_method/head";

    let output = Command::new(env!("CARGO_BIN_EXE_tenet"))
        .args(["--base", base_dir, "--head", head_dir, "--format", "json"])
        .output()
        .expect("Failed to run tenet");

    assert_eq!(
        output.status.code(),
        Some(1),
        "tenet should exit 1 (one forwards-compat impact found). stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let stdout = String::from_utf8_lossy(&output.stdout);
    let result: serde_json::Value = serde_json::from_str(&stdout)
        .unwrap_or_else(|_| panic!("Should be valid JSON. stdout: {}", stdout));

    let impacts = result["forwards_compat_impacts"].as_array().unwrap();

    // The inherited method must NOT be reported.
    assert!(
        !impacts
            .iter()
            .any(|i| i["breaking_change"]["method_name"] == "getData"),
        "Inherited method getData() must not be a forwards-compat false positive. Got: {:?}",
        impacts
    );

    // The genuinely new method must be reported, attributed to the RegionalInventory
    // subclass that the binding targets and to the inventory callee package.
    let new_method = impacts
        .iter()
        .find(|i| i["breaking_change"]["method_name"] == "newMethod")
        .unwrap_or_else(|| {
            panic!(
                "Expected a newMethod forwards-compat impact. Got: {:?}",
                impacts
            )
        });

    assert_eq!(new_method["binding_name"], "REGIONAL_INVENTORY");
    assert_eq!(new_method["callee_package"], "inventory");
    assert_eq!(
        new_method["breaking_change"]["class_name"],
        "RegionalInventory"
    );

    // newMethod() is the only impact - getData() (inherited) is suppressed.
    assert_eq!(
        impacts.len(),
        1,
        "Only newMethod should be reported. Got: {:?}",
        impacts
    );
    assert_eq!(result["summary"]["forwards_compat_impacts_count"], 1);
}
