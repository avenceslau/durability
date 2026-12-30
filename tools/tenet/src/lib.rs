//! Tenet - TypeScript API Backwards Compatibility Checker
//!
//! A library for detecting backwards-compatibility breakages in `DurableObject`
//! or `WorkerEntrypoint` classes by comparing TypeScript source code.
//!
//! # Example
//!
//! ```no_run
//! use tenet::differ::compare_classes;
//! use tenet::types::ClassDefinition;
//!
//! // Extract classes from your TypeScript source files
//! let base_classes: Vec<ClassDefinition> = vec![];
//! let head_classes: Vec<ClassDefinition> = vec![];
//!
//! // Compare and get breaking changes
//! let breaking_changes = compare_classes(&base_classes, &head_classes);
//!
//! for change in &breaking_changes {
//!     println!("Breaking change: {:?}", change);
//! }
//! ```

mod assignability;
pub mod caller_detector;
pub mod cloudflare_config;
pub mod config;
pub mod differ;
pub mod dts_generator;
pub mod dts_parser;
pub mod error;
pub mod extractor;
pub mod git;
pub mod impact;
pub mod lsp;
pub mod migrations;
pub mod module_resolver;
pub mod parser;
pub mod reporter;
pub mod resolver;
pub mod setup;
pub mod snapshot;
pub mod type_checker;
pub mod type_collector;
pub mod types;
pub mod visitor;
pub mod workspace;
pub mod wrangler;

// Re-export commonly used items at the crate root
pub use caller_detector::{
    build_interface_binding_map, detect_callers, detect_callers_full, detect_callers_with_checker,
    CallerDetector,
};
pub use config::{load_tenet_config, resolve, resolve_ignore_patterns, TenetProjectConfig};
pub use differ::{
    compare_classes, compare_enums, compare_interfaces, compare_type_aliases,
    compare_type_definitions,
};
pub use dts_generator::generate_dts;
pub use error::{Result, TenetError};
pub use extractor::{
    extract_all_packages_for_side, extract_classes_from_directory,
    extract_classes_from_package_with_registry, extract_classes_from_source,
    extract_classes_with_registry, register_file_types, RegistryAdapter, SideExtractionInput,
    SideExtractionResult,
};
pub use impact::{analyze_forwards_compat_without_callsites, analyze_service_binding_impacts};
pub use module_resolver::ModuleResolver;
pub use parser::{discover_typescript_files, parse_typescript, read_file};
pub use reporter::{report, report_monorepo, OutputFormat};
pub use resolver::TypeRegistry;
pub use snapshot::{is_snapshot_file, load_snapshot, load_snapshot_full, SnapshotData};
pub use type_collector::{collect_referenced_types, CollectedType, TypeDefinition, TypeLookup};
pub use types::{
    BreakingChange, CallerDetectionResult, ClassDefinition, ComparisonResult, MonorepoResult,
    MonorepoSummary, PackageResult, RpcCallSite, ServiceBindingImpact, StubSource,
};
pub use visitor::TypeExtractor;
pub use workspace::{is_monorepo, WorkspaceInfo, WorkspaceManager, WorkspacePackage};
pub use wrangler::{ServiceBinding, WranglerConfig};
