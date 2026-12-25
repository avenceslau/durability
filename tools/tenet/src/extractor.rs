//! Class extraction utilities for Tenet.
//!
//! This module provides functions to extract `DurableObject` and `WorkerEntrypoint`
//! classes from TypeScript source code. It supports:
//! - Single directory extraction
//! - Monorepo/workspace extraction with shared TypeRegistry
//! - Single file extraction for incremental updates (LSP)

use std::path::{Path, PathBuf};

use miette::{IntoDiagnostic, Result};
use oxc::allocator::Allocator;
use oxc::ast_visit::Visit;
use rustc_hash::{FxHashMap, FxHashSet};
use tracing::{debug, trace};

use crate::git::WorktreeResult;
use crate::parser::{
    discover_typescript_files_with_ignore, parse_typescript, read_file, ParsedFile,
};
use crate::resolver::baseline::FirstPass;
use crate::resolver::TypeRegistry;
use crate::type_checker::{Checker, TypeCheckerClient};
use crate::type_collector::TypeLookup;
use crate::types::{
    ClassDefinition, EnumDefinition, InterfaceDefinition, ResolvedType, TypeAliasDefinition,
};
use crate::visitor::TypeExtractor;
use crate::workspace::WorkspaceInfo;

// =============================================================================
// Directory Extraction
// =============================================================================

/// Extract classes from a directory (returns classes only).
///
/// This is the main entry point for extracting classes from a TypeScript project.
/// It handles:
/// - File discovery (excluding node_modules, .d.ts files, etc.)
/// - TypeRegistry creation with type checker support
/// - Two-pass extraction (first for types, second for classes)
///
/// # Arguments
/// * `dir` - Directory to extract from
/// * `tsconfig` - Optional path to tsconfig.json
/// * `checker` - Type checker backend, binary location and request timeout
/// * `workspace_packages` - Optional map of workspace package names to paths (for monorepos)
/// * `ignore_patterns` - Glob patterns to ignore
/// * `baseline` - Git worktree for reusable declarations, or `None` for uncached extraction
#[tracing::instrument(level = "debug", skip(tsconfig, checker, workspace_packages, ignore_patterns, baseline), fields(dir = %dir.display()))]
pub fn extract_classes_from_directory(
    dir: &Path,
    tsconfig: Option<&Path>,
    checker: &Checker,
    workspace_packages: Option<FxHashMap<String, PathBuf>>,
    ignore_patterns: &[String],
    baseline: Option<&WorktreeResult>,
) -> Result<Vec<ClassDefinition>> {
    let (classes, _) = extract_classes_with_reusable_caller_detection_client(
        dir,
        tsconfig,
        checker,
        workspace_packages,
        ignore_patterns,
        baseline,
    )?;
    Ok(classes)
}

pub fn extract_classes_with_reusable_caller_detection_client(
    dir: &Path,
    tsconfig: Option<&Path>,
    checker: &Checker,
    workspace_packages: Option<FxHashMap<String, PathBuf>>,
    ignore_patterns: &[String],
    baseline: Option<&WorktreeResult>,
) -> Result<(Vec<ClassDefinition>, Option<TypeCheckerClient>)> {
    let (classes, registry) = extract_classes_with_registry_internal(
        dir,
        tsconfig,
        checker,
        workspace_packages,
        ignore_patterns,
        SecondPass::ReachableFromClasses,
        baseline,
    )?;
    // Extraction can fall back after a timeout or disconnect. Caller detection
    // must still get a fresh worker in that case.
    let client = registry.into_checker_client();
    let reusable = checker.is_in_process() && !client.request_failed;
    Ok((classes, reusable.then_some(client)))
}

/// Extract classes from a directory and return the registry too.
///
/// This is useful when you need to collect referenced types (e.g., for snapshot generation).
pub fn extract_classes_with_registry(
    dir: &Path,
    tsconfig: Option<&Path>,
    checker: &Checker,
) -> Result<(Vec<ClassDefinition>, RegistryAdapter)> {
    extract_snapshot_classes(dir, tsconfig, checker, &[])
}

pub fn extract_snapshot_classes(
    dir: &Path,
    tsconfig: Option<&Path>,
    checker: &Checker,
    ignore_patterns: &[String],
) -> Result<(Vec<ClassDefinition>, RegistryAdapter)> {
    // Snapshot type collection looks types up by name in every file, so every
    // file needs its resolved types.
    let (classes, registry) = extract_classes_with_registry_internal(
        dir,
        tsconfig,
        checker,
        None,
        ignore_patterns,
        SecondPass::AllFiles,
        None,
    )?;
    Ok((classes, RegistryAdapter { registry }))
}

fn extract_classes_with_registry_internal(
    dir: &Path,
    tsconfig: Option<&Path>,
    checker: &Checker,
    workspace_packages: Option<FxHashMap<String, PathBuf>>,
    ignore_patterns: &[String],
    second_pass: SecondPass,
    baseline: Option<&WorktreeResult>,
) -> Result<(Vec<ClassDefinition>, TypeRegistry)> {
    let start = std::time::Instant::now();
    let files = discover_typescript_files_with_ignore(dir, ignore_patterns).into_diagnostic()?;
    trace!(
        file_count = files.len(),
        elapsed_ms = start.elapsed().as_millis(),
        "Discovered TypeScript files"
    );

    let start = std::time::Instant::now();
    debug!("Creating TypeRegistry with type checker support");
    let mut registry = TypeRegistry::with_checker(dir, tsconfig, checker)?;
    debug!(
        elapsed_ms = start.elapsed().as_millis(),
        "TypeRegistry created"
    );

    if let Some(ref packages) = workspace_packages {
        debug!(package_count = packages.len(), "Setting workspace packages");
        registry.set_workspace_packages(packages.clone());

        let ws_start = std::time::Instant::now();
        let mut ws_files_parsed = 0usize;
        for (pkg_name, pkg_path) in packages {
            if pkg_path == dir {
                continue;
            }
            trace!(package = %pkg_name, "Pre-parsing workspace package");
            if let Ok(pkg_files) = discover_typescript_files_with_ignore(pkg_path, ignore_patterns)
            {
                for file_path in &pkg_files {
                    if let Ok(parsed_file) = read_file(file_path, pkg_path) {
                        let allocator = Allocator::default();
                        if let Ok(parse_result) =
                            parse_typescript(&parsed_file.source, file_path, &allocator)
                        {
                            let relative_to_workspace = pkg_path
                                .join(&parsed_file.relative_path)
                                .to_string_lossy()
                                .to_string();
                            let mut extractor =
                                TypeExtractor::names_only(relative_to_workspace, &mut registry);
                            extractor.visit_program(&parse_result.program);
                            ws_files_parsed += 1;
                        }
                    }
                }
            }
        }
        debug!(
            elapsed_ms = ws_start.elapsed().as_millis(),
            files_parsed = ws_files_parsed,
            "Pre-parsed workspace packages"
        );
    }

    let all_classes =
        extract_classes_in_two_passes(&files, dir, &mut registry, second_pass, baseline)?;

    Ok((all_classes, registry))
}

// =============================================================================
// Directory Extraction with Existing Registry
// =============================================================================

/// Extract all classes from a directory using an existing registry.
///
/// This is useful for pre-populating an LSP registry with all files in a project,
/// ensuring that type resolution works correctly across all files.
///
/// # Arguments
/// * `dir` - Directory to extract from
/// * `registry` - The existing TypeRegistry to use (will be mutated)
/// * `ignore_patterns` - Glob patterns to ignore
///
/// # Returns
/// HashMap of relative file path -> classes in that file
pub fn extract_all_classes_with_existing_registry(
    dir: &Path,
    registry: &mut TypeRegistry,
    ignore_patterns: &[String],
) -> Result<std::collections::HashMap<String, Vec<ClassDefinition>>> {
    let start = std::time::Instant::now();
    let files = discover_typescript_files_with_ignore(dir, ignore_patterns).into_diagnostic()?;
    trace!(
        file_count = files.len(),
        elapsed_ms = start.elapsed().as_millis(),
        "Discovered TypeScript files for existing registry"
    );

    // First pass: collect type definitions and imports
    let start = std::time::Instant::now();
    for file_path in &files {
        let parsed_file = read_file(file_path, dir).into_diagnostic()?;
        let allocator = Allocator::default();

        registry.register_file_content(&parsed_file.relative_path, parsed_file.source.clone());

        let parse_result =
            parse_typescript(&parsed_file.source, file_path, &allocator).into_diagnostic()?;

        let mut extractor = TypeExtractor::names_only(parsed_file.relative_path.clone(), registry);
        extractor.visit_program(&parse_result.program);
    }
    debug!(
        elapsed_ms = start.elapsed().as_millis(),
        file_count = files.len(),
        "First pass complete (existing registry)"
    );

    // Second pass: extract class definitions with resolved types
    let start = std::time::Instant::now();
    let mut by_file: std::collections::HashMap<String, Vec<ClassDefinition>> =
        std::collections::HashMap::new();

    for file_path in &files {
        let parsed_file = read_file(file_path, dir).into_diagnostic()?;
        let allocator = Allocator::default();

        let parse_result =
            parse_typescript(&parsed_file.source, file_path, &allocator).into_diagnostic()?;

        let mut extractor = TypeExtractor::with_source(
            parsed_file.relative_path.clone(),
            registry,
            &parsed_file.source,
        );
        extractor.visit_program(&parse_result.program);

        if !extractor.classes.is_empty() {
            by_file.insert(parsed_file.relative_path, extractor.classes);
        }
    }
    debug!(
        elapsed_ms = start.elapsed().as_millis(),
        class_count = by_file.values().map(|v| v.len()).sum::<usize>(),
        "Second pass complete (existing registry)"
    );

    Ok(by_file)
}

// =============================================================================
// Package Extraction (with shared registry)
// =============================================================================

/// Extract classes from a single package using an existing registry.
///
/// This allows sharing a single type checker client across multiple package extractions,
/// which is critical for monorepo performance.
///
/// # Arguments
/// * `pkg_path` - Absolute path to the package directory
/// * `workspace_root` - Absolute path to the workspace root (used to compute paths relative to workspace)
/// * `registry` - The shared TypeRegistry
/// * `ignore_patterns` - Patterns to ignore when discovering files
pub fn extract_classes_from_package_with_registry(
    pkg_path: &Path,
    workspace_root: &Path,
    registry: &mut TypeRegistry,
    ignore_patterns: &[String],
) -> Result<Vec<ClassDefinition>> {
    let files =
        discover_typescript_files_with_ignore(pkg_path, ignore_patterns).into_diagnostic()?;

    extract_classes_in_two_passes(
        &files,
        workspace_root,
        registry,
        SecondPass::ReachableFromClasses,
        None,
    )
}

#[derive(Clone, Copy)]
enum SecondPass {
    AllFiles,
    ReachableFromClasses,
}

fn extract_classes_in_two_passes(
    files: &[PathBuf],
    root: &Path,
    registry: &mut TypeRegistry,
    second_pass: SecondPass,
    baseline: Option<&WorktreeResult>,
) -> Result<Vec<ClassDefinition>> {
    let start = std::time::Instant::now();
    let mut first_pass = FirstPass::new(baseline);
    let parsed_files = files
        .iter()
        .map(|path| first_pass.register(path, root, registry))
        .collect::<Result<Vec<_>>>()?;
    first_pass.finish();
    debug!(
        elapsed_ms = start.elapsed().as_millis(),
        file_count = files.len(),
        "First pass complete"
    );

    let mut files_by_key = FxHashMap::default();
    for file in &parsed_files {
        registry.register_file_content(&file.relative_path, file.source.clone());
        files_by_key.insert(file.relative_path.as_str(), file);
    }
    let keys: Vec<&str> = files_by_key.keys().copied().collect();
    let second_pass_keys = match second_pass {
        SecondPass::AllFiles => dependencies_first(registry, &keys, keys.clone()),
        SecondPass::ReachableFromClasses => files_reachable_from_classes(registry, &keys),
    };

    let start = std::time::Instant::now();
    let mut all_classes = Vec::new();
    for key in &second_pass_keys {
        all_classes.extend(extract_file_classes(files_by_key[key.as_str()], registry)?);
    }
    debug!(
        elapsed_ms = start.elapsed().as_millis(),
        class_count = all_classes.len(),
        second_pass_files = second_pass_keys.len(),
        "Second pass complete"
    );

    Ok(all_classes)
}

fn extract_file_classes(
    file: &ParsedFile,
    registry: &mut TypeRegistry,
) -> Result<Vec<ClassDefinition>> {
    let allocator = Allocator::default();
    let parsed = parse_typescript(&file.source, &file.path, &allocator).into_diagnostic()?;
    let mut extractor =
        TypeExtractor::with_source(file.relative_path.clone(), registry, &file.source);
    extractor.visit_program(&parsed.program);
    Ok(extractor.classes)
}

/// Files of the package whose second pass can change a class signature: files
/// that declare a class, and the package files they reach through imports and
/// re-exports. Type lookups only follow those edges, so skipping the second
/// pass (and its type checker hovers) everywhere else leaves the result as is.
fn files_reachable_from_classes(registry: &TypeRegistry, keys: &[&str]) -> Vec<String> {
    let mut roots = keys.to_vec();
    roots.retain(|key| registry.classes.contains_key(*key) || registry.has_class_sources(key));
    dependencies_first(registry, keys, roots)
}

/// The roots and the package files they reach, each after its dependencies: a
/// signature only expands an imported alias whose file has already been through
/// the second pass.
fn dependencies_first(registry: &TypeRegistry, keys: &[&str], mut roots: Vec<&str>) -> Vec<String> {
    let in_package: FxHashSet<&str> = keys.iter().copied().collect();
    roots.sort_unstable();

    let mut seen = FxHashSet::default();
    let mut ordered = Vec::new();
    for root in roots {
        let mut stack = vec![(root.to_string(), false)];
        while let Some((key, dependencies_done)) = stack.pop() {
            if dependencies_done {
                ordered.push(key);
                continue;
            }
            if !seen.insert(key.clone()) {
                continue;
            }
            let mut dependencies = registry.module_dependencies(&key);
            dependencies.retain(|dependency| in_package.contains(dependency.as_str()));
            dependencies.sort_unstable();
            stack.push((key, true));
            stack.extend(dependencies.into_iter().map(|key| (key, false)));
        }
    }
    ordered
}

// =============================================================================
// Single Source Extraction (for LSP incremental updates)
// =============================================================================

/// Extract classes from a single source string using an existing registry.
///
/// This is used by the LSP for incremental updates when a file changes.
/// The registry should already have type information from the first pass.
///
/// # Arguments
/// * `source` - The TypeScript source code
/// * `file_path` - The relative file path (used as key in registry)
/// * `registry` - The shared TypeRegistry (must have been pre-populated with first pass)
///
/// # Returns
/// Vector of extracted class definitions
pub fn extract_classes_from_source(
    source: &str,
    file_path: &str,
    registry: &mut TypeRegistry,
) -> Vec<ClassDefinition> {
    let allocator = Allocator::default();
    let path = PathBuf::from(file_path);

    // Clear old data for this file first to prevent stale type information
    registry.clear_file(file_path);

    // Register/update the file content
    registry.register_file_content(file_path, source.to_string());

    // Parse the source
    let parse_result = match parse_typescript(source, &path, &allocator) {
        Ok(r) => r,
        Err(e) => {
            debug!(file_path = %file_path, error = ?e, "Failed to parse TypeScript");
            return vec![];
        }
    };

    // First pass: collect type definitions and imports
    let mut extractor = TypeExtractor::names_only(file_path.to_string(), registry);
    extractor.visit_program(&parse_result.program);

    // Second pass: extract class definitions with resolved types
    let mut extractor = TypeExtractor::with_source(file_path.to_string(), registry, source);
    extractor.visit_program(&parse_result.program);

    extractor.classes
}

/// Register a file's types in the registry without extracting classes.
///
/// This is the "first pass" that collects type definitions, imports, and exports.
/// Call this for all files before calling `extract_classes_from_source`.
///
/// # Arguments
/// * `source` - The TypeScript source code
/// * `file_path` - The relative file path (used as key in registry)
/// * `registry` - The shared TypeRegistry
pub fn register_file_types(source: &str, file_path: &str, registry: &mut TypeRegistry) {
    let allocator = Allocator::default();
    let path = PathBuf::from(file_path);

    // Clear old data for this file first to prevent stale type information
    registry.clear_file(file_path);

    // Register the file content
    registry.register_file_content(file_path, source.to_string());

    // Parse the source
    let parse_result = match parse_typescript(source, &path, &allocator) {
        Ok(r) => r,
        Err(e) => {
            debug!(file_path = %file_path, error = ?e, "Failed to parse TypeScript");
            return;
        }
    };

    // First pass only: collect type definitions and imports
    let mut extractor = TypeExtractor::names_only(file_path.to_string(), registry);
    extractor.visit_program(&parse_result.program);
}

// =============================================================================
// Batch Extraction (for monorepos)
// =============================================================================

/// Data needed for extracting classes from one side (base or head) of a comparison.
pub struct SideExtractionInput {
    pub tsconfig: Option<PathBuf>,
    pub workspace: WorkspaceInfo,
    pub workspace_packages: FxHashMap<String, PathBuf>,
    /// (package_name, package_path, tsconfig_path)
    pub package_paths: Vec<(String, PathBuf, Option<PathBuf>)>,
}

pub struct SideExtractionResult {
    pub classes_by_package: FxHashMap<String, Vec<ClassDefinition>>,
    /// The side's type checker, rooted at the workspace root. Its projects are
    /// already loaded, so caller detection reuses it instead of starting another.
    pub checker_client: TypeCheckerClient,
}

/// Extract classes from all packages on one side using a single type checker client.
///
/// This is the most efficient way to extract classes from a monorepo, as it:
/// - Creates a single TypeRegistry (and type checker process) for all packages
/// - Pre-parses all workspace packages for cross-package type resolution
/// - Extracts classes from each package with the shared registry
pub fn extract_all_packages_for_side(
    input: SideExtractionInput,
    checker: &Checker,
    ignore_patterns: &[String],
    baseline: Option<&WorktreeResult>,
) -> Result<SideExtractionResult> {
    let mut first_pass = FirstPass::new(baseline);
    let mut registry =
        TypeRegistry::with_checker(&input.workspace.root, input.tsconfig.as_deref(), checker)?;

    registry.set_workspace_packages(input.workspace_packages.clone());
    let root = &input.workspace.root;
    let selected: FxHashSet<_> = input
        .package_paths
        .iter()
        .map(|(_, path, _)| path)
        .collect();

    // Shared libraries contribute names even when they are not selected for comparison.
    for path in input
        .workspace_packages
        .values()
        .filter(|path| !selected.contains(path))
    {
        let Ok(files) = discover_typescript_files_with_ignore(path, ignore_patterns) else {
            continue;
        };
        for file in files {
            if let Err(error) = first_pass.register(&file, root, &mut registry) {
                debug!(%error, "Could not pre-parse shared file");
            }
        }
    }

    // Cross-package imports need every worker's names before any signatures are resolved.
    let mut workers = Vec::new();
    for (name, path, _) in input.package_paths {
        if !path.exists() {
            continue;
        }
        let files =
            discover_typescript_files_with_ignore(&path, ignore_patterns).into_diagnostic()?;
        let mut paths = FxHashMap::default();
        for path in files {
            let file = first_pass.register(&path, root, &mut registry)?;
            paths.insert(file.relative_path, path);
        }
        workers.push((name, paths));
    }

    first_pass.finish();
    let mut classes_by_package = FxHashMap::default();
    // Re-read only reachable files rather than holding both workspaces' sources in memory.
    for (name, paths) in workers {
        let keys: Vec<_> = paths.keys().map(String::as_str).collect();
        let mut classes = Vec::new();
        for key in files_reachable_from_classes(&registry, &keys) {
            let file = read_file(&paths[&key], root).into_diagnostic()?;
            registry.register_file_content(&key, file.source.clone());
            classes.extend(extract_file_classes(&file, &mut registry)?);
            registry.discard_file_content(&key);
        }
        classes_by_package.insert(name, classes);
    }

    Ok(SideExtractionResult {
        classes_by_package,
        checker_client: registry.into_checker_client(),
    })
}

// =============================================================================
// TypeLookup adapter for TypeRegistry
// =============================================================================

/// Adapter to implement TypeLookup for TypeRegistry.
///
/// This is used by type collection to access types from the registry.
pub struct RegistryAdapter {
    pub registry: TypeRegistry,
}

impl RegistryAdapter {
    /// Parse all external files referenced by imports in the project.
    /// This is useful for type collection where we need to find types
    /// that are imported from external packages (node_modules).
    pub fn parse_all_external_imports(&self) {
        self.registry.parse_all_external_imports()
    }
}

impl TypeLookup for RegistryAdapter {
    fn get_type_alias(&self, name: &str, file_path: &str) -> Option<&TypeAliasDefinition> {
        self.registry.get_type_alias_direct(name, file_path)
    }

    fn get_interface(&self, name: &str, file_path: &str) -> Option<&InterfaceDefinition> {
        self.registry.get_interface_direct(name, file_path)
    }

    fn get_enum(&self, name: &str, file_path: &str) -> Option<&EnumDefinition> {
        self.registry.get_enum_direct(name, file_path)
    }

    fn all_type_aliases(&self) -> Vec<(&str, &str, &TypeAliasDefinition)> {
        self.registry.all_type_aliases()
    }

    fn all_interfaces(&self) -> Vec<(&str, &str, &InterfaceDefinition)> {
        self.registry.all_interfaces()
    }

    fn all_enums(&self) -> Vec<(&str, &str, &EnumDefinition)> {
        self.registry.all_enums()
    }

    fn all_external_type_aliases(&self) -> Vec<(String, String, TypeAliasDefinition)> {
        self.registry.all_external_type_aliases()
    }

    fn all_external_interfaces(&self) -> Vec<(String, String, InterfaceDefinition)> {
        self.registry.all_external_interfaces()
    }

    fn all_external_enums(&self) -> Vec<(String, String, EnumDefinition)> {
        self.registry.all_external_enums()
    }

    fn get_package_name_for_path(&self, file_path: &str) -> Option<String> {
        self.registry.get_package_name_for_path(file_path)
    }

    fn type_has_unresolvable_references(&self, ty: &ResolvedType) -> bool {
        self.registry.type_has_unresolvable_references(ty)
    }

    fn resolve_external_type_with_checker(
        &self,
        type_name: &str,
        file_path: &str,
    ) -> Option<ResolvedType> {
        self.registry
            .resolve_external_type_with_checker(type_name, file_path)
    }

    fn expand_utility_types(&self, ty: ResolvedType, file_path: &str) -> ResolvedType {
        self.registry.expand_utility_types(ty, file_path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn second_pass_covers_class_files_and_their_imports_only() {
        let dir = tempfile::tempdir().unwrap();
        let files = [
            (
                "worker.ts",
                "import { WorkerEntrypoint } from 'cloudflare:workers';\n\
                 import { Input } from './types';\n\
                 export class Worker extends WorkerEntrypoint { run(input: Input) {} }\n",
            ),
            (
                "types.ts",
                "export { Inner as Input } from './inner';\nexport type Local = string;\n",
            ),
            ("inner.ts", "export type Inner = { a: string };\n"),
            ("script.ts", "export type Unused = { b: number };\n"),
        ];
        for (name, source) in files {
            std::fs::write(dir.path().join(name), source).unwrap();
        }
        let mut registry = TypeRegistry::with_checker(dir.path(), None, &Checker::default())
            .expect("bundled tsrs starts");
        for (name, source) in files {
            let allocator = Allocator::default();
            let program = parse_typescript(source, Path::new(name), &allocator)
                .unwrap()
                .program;
            TypeExtractor::new(name.to_string(), &mut registry).visit_program(&program);
        }

        let keys: Vec<&str> = files.iter().map(|(name, _)| *name).collect();
        let reachable = files_reachable_from_classes(&registry, &keys);

        let mut reachable: Vec<&str> = reachable.iter().map(String::as_str).collect();
        reachable.sort_unstable();
        assert_eq!(reachable, ["inner.ts", "types.ts", "worker.ts"]);
    }
}
