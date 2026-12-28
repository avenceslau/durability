use oxc::allocator::Allocator;
use std::path::Path;
use tenet::type_checker::Checker;
use tenet::{extract_classes_from_source, TypeRegistry};
use tenet_core::differ::{check_comparison_depth, compare_classes};
use tenet_core::revision::{Revision, RevisionError};
use tenet_core::snapshot::SnapshotData;
use tenet_core::types::{BreakingChange, SourceSpan};

#[test]
fn rejects_host_file_missing_from_revision() {
    let specifier = "./tests/fixtures/v1/do.ts";
    assert!(Path::new(specifier).is_file());
    let source = format!("import '{specifier}';");
    let revision = Revision::new(&[("worker.ts", &source)], &["worker.ts"]).unwrap();
    assert_eq!(
        revision.resolve("worker.ts", specifier),
        Err(RevisionError::MissingImport(specifier.into()))
    );
}

#[test]
fn source_declarations_match_native_json_and_locations() {
    let dir = tempfile::tempdir().unwrap();
    let mut registry = TypeRegistry::with_checker(dir.path(), None, &Checker::default()).unwrap();
    let declarations = |source: &str| {
        let revision = Revision::new(&[("worker.ts", source)], &["worker.ts"]).unwrap();
        let allocator = Allocator::default();
        let modules = revision.parse(&allocator).unwrap();
        SnapshotData::from_program(&modules["worker.ts"].program, Path::new("worker.ts")).classes
    };

    let source = "import { DurableObject } from 'cloudflare:workers';
export class Store extends DurableObject {
  put(value: string): void {}
  private save(): void {}
  protected update(): void {}
  #reset(): void {}
}";
    let native = extract_classes_from_source(source, "worker.ts", &mut registry);
    let base = declarations(source);
    assert_eq!(
        serde_json::to_value(&base).unwrap(),
        serde_json::to_value(&native).unwrap()
    );

    let head = declarations(&source.replace("string", "number"));
    let changes = compare_classes(&base, &head);
    check_comparison_depth().unwrap();
    assert!(matches!(
        changes.as_slice(),
        [BreakingChange::ParameterTypeChanged { .. }]
    ));
    assert_eq!(changes[0].location(), Some(SourceSpan::new(3, 7)));
}
