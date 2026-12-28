use oxc::allocator::Allocator;
use std::path::Path;
use tenet_core::differ::{
    check_comparison_depth, compare_classes, compare_enums, compare_interfaces,
};
use tenet_core::parser::parse_module;
use tenet_core::snapshot::SnapshotData;
use tenet_core::types::{BreakingChange::*, SourceSpan};

fn declarations(source: &str) -> SnapshotData {
    let allocator = Allocator::default();
    let path = Path::new("api.ts");
    let parsed = parse_module(source, path, &allocator).unwrap();
    SnapshotData::from_program(&parsed.program, path)
}

#[test]
fn method_changes_point_to_head_parameters_or_method_names() {
    let base = declarations(
        "class Store extends DurableObject {
        add(): void {}
        set(key: string): void {}
        get(key?: string): void {}
        read(): string { return ''; }
    }",
    );
    let head = declarations(
        "\nclass Store extends DurableObject {
  add(key: string): void {}
  set(key: number): void {}
  get(key: string): void {}
  read(): number { return 1; }
}",
    );
    let changes = compare_classes(&base.classes, &head.classes);
    check_comparison_depth().unwrap();
    assert_eq!(changes.len(), 4);
    for change in changes {
        let expected = match change {
            ParameterAdded { .. } => SourceSpan::new(3, 7),
            ParameterTypeChanged { .. } => SourceSpan::new(4, 7),
            ParameterBecameRequired { .. } => SourceSpan::new(5, 7),
            ReturnTypeChanged { .. } => SourceSpan::new(6, 3),
            _ => panic!("unexpected change: {change:?}"),
        };
        assert_eq!(change.location(), Some(expected));
    }
}

#[test]
fn property_changes_point_to_head_properties_or_surviving_interface() {
    let base = declarations("interface Data { removed: string; changed: string }");
    let head = declarations(
        "\ninterface Data {
  added: number;
  changed: number;
}",
    );
    let changes = compare_interfaces(&base.interfaces, &head.interfaces, "api.ts");
    check_comparison_depth().unwrap();
    assert_eq!(changes.len(), 3);
    for change in changes {
        let expected = match change {
            TypeDefinitionPropertyRemoved { .. } => SourceSpan::new(2, 11),
            TypeDefinitionPropertyAdded { .. } => SourceSpan::new(3, 3),
            TypeDefinitionPropertyTypeChanged { .. } => SourceSpan::new(4, 3),
            _ => panic!("unexpected change: {change:?}"),
        };
        assert_eq!(change.location(), Some(expected));
    }
}

#[test]
fn enum_changes_point_to_head_members_or_surviving_enum() {
    let base = declarations("enum Status { Removed = 1, Changed = 2 }");
    let head = declarations("\nenum Status {\n  Changed = 3\n}");
    let changes = compare_enums(&base.enums, &head.enums, "api.ts");
    check_comparison_depth().unwrap();
    assert_eq!(changes.len(), 2);
    for change in changes {
        let expected = match change {
            EnumMemberRemoved { .. } => SourceSpan::new(2, 6),
            EnumMemberValueChanged { .. } => SourceSpan::new(3, 3),
            _ => panic!("unexpected change: {change:?}"),
        };
        assert_eq!(change.location(), Some(expected));
    }
}
