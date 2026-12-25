//! Workspace state management for the Tenet LSP.
//!
//! This module manages the workspace state including:
//! - Cached worktree for baseline comparison
//! - Extracted baseline classes
//! - Shared TypeRegistry for head (current) code
//! - Incremental updates when files change

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use rustc_hash::FxHashMap;
use tracing::{debug, info, warn};

use crate::extractor::{
    extract_all_classes_with_existing_registry, extract_all_packages_for_side,
    extract_classes_from_directory, extract_classes_from_source, register_file_types,
    SideExtractionInput,
};
use crate::git::{prepare_worktree, resolve_commit, WorktreeResult};
use crate::resolver::TypeRegistry;
use crate::type_checker::Checker;
use crate::types::ClassDefinition;
use crate::workspace::{is_monorepo, WorkspaceInfo};

/// State for a single workspace in the LSP.
///
/// This holds all the cached data needed for efficient breaking change detection:
/// - The baseline worktree (cached on disk)
/// - Extracted baseline classes (in memory)
/// - Shared TypeRegistry for the head code (single type checker process)
pub struct WorkspaceState {
    /// The git repository root
    pub git_root: PathBuf,

    /// The git ref we're comparing against (e.g., "origin/main")
    pub base_ref: String,

    /// The cached worktree for the baseline
    pub worktree: Option<WorktreeResult>,

    /// Extracted classes from the baseline, keyed by relative file path
    pub base_classes: HashMap<String, Vec<ClassDefinition>>,

    /// Shared TypeRegistry for the head (current) code
    /// This holds a single type checker client that's reused across all files
    pub head_registry: Option<TypeRegistry>,

    /// Extracted classes from the head, keyed by relative file path
    pub head_classes: HashMap<String, Vec<ClassDefinition>>,

    /// Whether this is a monorepo workspace
    pub is_monorepo: bool,

    /// Workspace info (for monorepos)
    pub workspace_info: Option<WorkspaceInfo>,

    /// Type checker backend, binary location and request timeout
    pub checker: Checker,

    /// Glob patterns to exclude files from analysis
    pub ignore_patterns: Vec<String>,
}

impl WorkspaceState {
    /// Initialize workspace state for a git repository.
    ///
    /// This:
    /// 1. Prepares a cached worktree for the baseline
    /// 2. Extracts all baseline classes
    /// 3. Creates a shared TypeRegistry for head code
    /// 4. Pre-parses all head files into the registry
    pub fn initialize(
        git_root: PathBuf,
        base_ref: String,
        checker: Checker,
        ignore_patterns: Vec<String>,
    ) -> Result<Self, String> {
        info!(
            git_root = %git_root.display(),
            base_ref = %base_ref,
            "Initializing workspace state"
        );

        // Check if this is a monorepo
        let is_monorepo_workspace = is_monorepo(&git_root);
        debug!(
            is_monorepo = is_monorepo_workspace,
            "Detected workspace type"
        );

        // Prepare the baseline worktree (with caching)
        let worktree = match prepare_worktree(&git_root, &base_ref, false, false) {
            Ok(wt) => {
                info!(
                    worktree_path = %wt.path.display(),
                    cached = wt.cached,
                    "Prepared baseline worktree"
                );
                Some(wt)
            }
            Err(e) => {
                warn!(error = %e, "Failed to prepare worktree, will skip baseline comparison");
                None
            }
        };

        // Extract baseline classes
        let mut base_classes = HashMap::new();
        if let Some(ref wt) = worktree {
            match Self::extract_all_classes(&wt.path, &checker, &ignore_patterns) {
                Ok(classes) => {
                    info!(
                        class_count = classes.values().map(|v| v.len()).sum::<usize>(),
                        file_count = classes.len(),
                        "Extracted baseline classes"
                    );
                    base_classes = classes;
                }
                Err(e) => {
                    warn!(error = %e, "Failed to extract baseline classes");
                }
            }
        }

        // Create shared TypeRegistry for head code
        let mut head_registry = match TypeRegistry::with_checker(&git_root, None, &checker) {
            Ok(registry) => {
                debug!("Created head TypeRegistry with type checker support");
                Some(registry)
            }
            Err(e) => {
                warn!(error = %e, "Failed to create head TypeRegistry");
                None
            }
        };

        // Pre-populate head registry with all source files so type resolution works
        // This ensures that when we extract classes from a single file, we have all
        // the type definitions available (similar to baseline extraction)
        let mut head_classes = HashMap::new();
        if let Some(ref mut registry) = head_registry {
            match extract_all_classes_with_existing_registry(&git_root, registry, &ignore_patterns)
            {
                Ok(classes) => {
                    info!(
                        class_count = classes.values().map(|v| v.len()).sum::<usize>(),
                        file_count = classes.len(),
                        "Pre-extracted head classes for type resolution"
                    );
                    head_classes = classes;
                }
                Err(e) => {
                    warn!(error = %e, "Failed to pre-extract head classes");
                }
            }
        }

        // Get workspace info if monorepo
        let workspace_info = if is_monorepo_workspace {
            WorkspaceInfo::detect(&git_root).ok().flatten()
        } else {
            None
        };

        Ok(Self {
            git_root,
            base_ref,
            worktree,
            base_classes,
            head_registry,
            head_classes,
            is_monorepo: is_monorepo_workspace,
            workspace_info,
            checker,
            ignore_patterns,
        })
    }

    /// Extract all classes from a directory, returning them keyed by relative file path.
    fn extract_all_classes(
        dir: &Path,
        checker: &Checker,
        ignore_patterns: &[String],
    ) -> Result<HashMap<String, Vec<ClassDefinition>>, String> {
        // Check if this is a monorepo
        if is_monorepo(dir) {
            Self::extract_monorepo_classes(dir, checker, ignore_patterns)
        } else {
            Self::extract_single_dir_classes(dir, checker, ignore_patterns)
        }
    }

    /// Extract classes from a single directory (non-monorepo).
    fn extract_single_dir_classes(
        dir: &Path,
        checker: &Checker,
        ignore_patterns: &[String],
    ) -> Result<HashMap<String, Vec<ClassDefinition>>, String> {
        let classes =
            extract_classes_from_directory(dir, None, checker, None, ignore_patterns, None)
                .map_err(|e| format!("Failed to extract classes: {}", e))?;

        // Group classes by file path
        let mut by_file: HashMap<String, Vec<ClassDefinition>> = HashMap::new();
        for class in classes {
            by_file
                .entry(class.file_path.clone())
                .or_default()
                .push(class);
        }

        Ok(by_file)
    }

    /// Extract classes from a monorepo.
    fn extract_monorepo_classes(
        dir: &Path,
        checker: &Checker,
        ignore_patterns: &[String],
    ) -> Result<HashMap<String, Vec<ClassDefinition>>, String> {
        let workspace = WorkspaceInfo::detect(dir)
            .map_err(|e| format!("Failed to detect workspace: {}", e))?
            .ok_or_else(|| "Not a valid workspace".to_string())?;

        let workspace_packages: FxHashMap<String, PathBuf> = workspace
            .packages
            .values()
            .map(|pkg| (pkg.name.clone(), workspace.root.join(&pkg.path)))
            .collect();

        let worker_packages = workspace.worker_packages();
        let package_paths: Vec<_> = worker_packages
            .iter()
            .map(|pkg| {
                let pkg_path = workspace.root.join(&pkg.path);
                let tsconfig = pkg_path.join("tsconfig.json");
                let tsconfig = if tsconfig.exists() {
                    Some(tsconfig)
                } else {
                    None
                };
                (pkg.name.clone(), pkg_path, tsconfig)
            })
            .collect();

        let input = SideExtractionInput {
            tsconfig: None,
            workspace,
            workspace_packages,
            package_paths,
        };

        let result = extract_all_packages_for_side(input, checker, ignore_patterns, None)
            .map_err(|e| format!("Failed to extract packages: {}", e))?;

        // Flatten classes by package into classes by file
        let mut by_file: HashMap<String, Vec<ClassDefinition>> = HashMap::new();
        for (_pkg_name, classes) in result.classes_by_package {
            for class in classes {
                by_file
                    .entry(class.file_path.clone())
                    .or_default()
                    .push(class);
            }
        }

        Ok(by_file)
    }

    /// Register a file's content and types in the head registry.
    ///
    /// Call this when a file is opened or its content changes.
    /// This updates the registry but does NOT extract classes yet.
    pub fn register_file(&mut self, relative_path: &str, content: &str) {
        if let Some(ref mut registry) = self.head_registry {
            register_file_types(content, relative_path, registry);
        }
    }

    /// Extract classes from a single file in the head.
    ///
    /// This should be called after `register_file` to extract classes
    /// with full type resolution.
    pub fn extract_file_classes(&mut self, relative_path: &str, content: &str) {
        if let Some(ref mut registry) = self.head_registry {
            let classes = extract_classes_from_source(content, relative_path, registry);
            if classes.is_empty() {
                self.head_classes.remove(relative_path);
            } else {
                self.head_classes.insert(relative_path.to_string(), classes);
            }
        }
    }

    /// Get baseline classes for a specific file.
    pub fn get_baseline_classes(&self, relative_path: &str) -> Option<&Vec<ClassDefinition>> {
        self.base_classes.get(relative_path)
    }

    /// Get head classes for a specific file.
    pub fn get_head_classes(&self, relative_path: &str) -> Option<&Vec<ClassDefinition>> {
        self.head_classes.get(relative_path)
    }

    /// Refresh the baseline when the base_ref changes.
    pub fn refresh_baseline(&mut self, new_base_ref: String) -> Result<(), String> {
        info!(
            old_ref = %self.base_ref,
            new_ref = %new_base_ref,
            "Refreshing baseline"
        );

        self.base_ref = new_base_ref.clone();

        // Prepare new worktree
        self.worktree = match prepare_worktree(&self.git_root, &new_base_ref, false, false) {
            Ok(wt) => {
                info!(
                    worktree_path = %wt.path.display(),
                    cached = wt.cached,
                    "Prepared new baseline worktree"
                );
                Some(wt)
            }
            Err(e) => {
                warn!(error = %e, "Failed to prepare worktree");
                return Err(format!("Failed to prepare worktree: {}", e));
            }
        };

        // Re-extract baseline classes
        if let Some(ref wt) = self.worktree {
            match Self::extract_all_classes(&wt.path, &self.checker, &self.ignore_patterns) {
                Ok(classes) => {
                    info!(
                        class_count = classes.values().map(|v| v.len()).sum::<usize>(),
                        file_count = classes.len(),
                        "Re-extracted baseline classes"
                    );
                    self.base_classes = classes;
                }
                Err(e) => {
                    warn!(error = %e, "Failed to re-extract baseline classes");
                    return Err(e);
                }
            }
        }

        Ok(())
    }

    /// Convert an absolute file path to a path relative to the git root.
    pub fn to_relative_path(&self, absolute_path: &Path) -> Option<String> {
        absolute_path
            .strip_prefix(&self.git_root)
            .ok()
            .map(|p| p.to_string_lossy().to_string())
    }

    /// Get the current commit hash of the base_ref by re-resolving it.
    /// This checks if the ref has moved (e.g., after `git fetch`).
    pub fn get_current_base_commit(&self) -> Option<String> {
        resolve_commit(&self.git_root, &self.base_ref).ok()
    }

    /// Get the cached worktree's commit hash.
    pub fn get_cached_commit(&self) -> Option<&str> {
        self.worktree.as_ref().map(|wt| wt.commit_hash.as_str())
    }

    /// Check if the baseline has changed and refresh if needed.
    /// Returns true if the baseline was refreshed.
    pub fn check_and_refresh_baseline_if_needed(&mut self) -> Result<bool, String> {
        let current_commit = match self.get_current_base_commit() {
            Some(c) => c,
            None => return Ok(false), // Can't resolve ref, skip check
        };

        let cached_commit = match self.get_cached_commit() {
            Some(c) => c,
            None => return Ok(false), // No cached worktree, skip
        };

        if current_commit == cached_commit {
            return Ok(false); // No change
        }

        info!(
            old_commit = %cached_commit,
            new_commit = %current_commit,
            base_ref = %self.base_ref,
            "Baseline ref has moved, refreshing"
        );

        self.refresh_baseline(self.base_ref.clone())?;
        Ok(true)
    }
}
