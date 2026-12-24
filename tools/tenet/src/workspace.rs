//! Workspace detection and package discovery for monorepos.
//!
//! This module handles:
//! - Detecting workspace type (pnpm, npm, yarn)
//! - Parsing workspace configuration files
//! - Building package name -> path mappings
//! - Discovering worker and shared packages

use glob::{MatchOptions, Pattern};
use rustc_hash::FxHashMap;
use serde::Deserialize;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use tracing::{debug, info, trace};

use crate::cloudflare_config::{is_cloudflare_config, load_cloudflare_configs};
use crate::error::{Result, TenetError};
use crate::wrangler::{find_wrangler_config, find_wrangler_configs, WranglerConfig};

/// Workspace information for a monorepo.
#[derive(Debug, Clone)]
pub struct WorkspaceInfo {
    /// Root directory of the workspace
    pub root: PathBuf,
    /// Type of workspace manager
    pub manager: WorkspaceManager,
    /// All packages in the workspace (name -> package info)
    pub packages: HashMap<String, WorkspacePackage>,
}

/// Type of package manager / workspace tool.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkspaceManager {
    Pnpm,
    Npm,
    Yarn,
    Standalone,
}

impl std::fmt::Display for WorkspaceManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            WorkspaceManager::Pnpm => write!(f, "pnpm"),
            WorkspaceManager::Npm => write!(f, "npm"),
            WorkspaceManager::Yarn => write!(f, "yarn"),
            WorkspaceManager::Standalone => write!(f, "standalone"),
        }
    }
}

/// Information about a single package in the workspace.
#[derive(Debug, Clone)]
pub struct WorkspacePackage {
    /// Package name (from package.json)
    pub name: String,
    /// Path to the package directory (relative to workspace root)
    pub path: PathBuf,
    /// Entry point (from package.json main/module/types field)
    pub entry_point: Option<PathBuf>,
    /// Dependencies (package name -> version specifier)
    pub dependencies: HashMap<String, String>,
    /// Whether this is a worker package (has wrangler config)
    pub is_worker: bool,
    /// Parsed wrangler config (if worker package)
    pub wrangler_config: Option<WranglerConfig>,
    /// Whether the wrangler config has no script, only static assets
    pub assets_only: bool,
}

/// Discovered worker package with its configuration.
#[derive(Debug, Clone)]
pub struct WorkerPackage {
    /// Package name
    pub name: String,
    /// Path to the package directory
    pub path: PathBuf,
    /// Wrangler configuration
    pub config: WranglerConfig,
}

// Deserialization structures

#[derive(Debug, Deserialize)]
struct PnpmWorkspace {
    packages: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
struct PackageJson {
    name: Option<String>,
    main: Option<String>,
    module: Option<String>,
    types: Option<String>,
    workspaces: Option<WorkspacesField>,
    dependencies: Option<HashMap<String, String>>,
    #[serde(rename = "devDependencies")]
    dev_dependencies: Option<HashMap<String, String>>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum WorkspacesField {
    Array(Vec<String>),
    Object { packages: Vec<String> },
}

impl WorkspaceInfo {
    pub fn single_worker(root: &Path, name: &str, config: Option<WranglerConfig>) -> Self {
        let worker = WorkspacePackage {
            name: name.to_owned(),
            path: PathBuf::new(),
            entry_point: None,
            dependencies: HashMap::new(),
            is_worker: true,
            wrangler_config: config,
            assets_only: false,
        };
        Self {
            root: root.to_owned(),
            manager: WorkspaceManager::Standalone,
            packages: HashMap::from([(worker.name.clone(), worker)]),
        }
    }

    /// Detect workspace configuration from a directory.
    ///
    /// Checks for:
    /// 1. pnpm-workspace.yaml (pnpm workspaces)
    /// 2. package.json with workspaces field (npm/yarn workspaces)
    ///
    /// Returns None if no workspace configuration is found.
    pub fn detect(root: &Path) -> Result<Option<Self>> {
        debug!(root = %root.display(), "Detecting workspace configuration");

        // Check for pnpm workspace
        let pnpm_workspace = root.join("pnpm-workspace.yaml");
        if pnpm_workspace.exists() {
            trace!("Found pnpm-workspace.yaml");
            return Self::from_pnpm(root, &pnpm_workspace).map(Some);
        }

        // Check for npm/yarn workspace in package.json
        let package_json = root.join("package.json");
        if package_json.exists() {
            trace!("Checking package.json for workspaces field");
            if let Some(info) = Self::from_package_json(root, &package_json)? {
                return Ok(Some(info));
            }
        }

        debug!("No workspace configuration found");
        Ok(None)
    }

    /// Parse pnpm workspace configuration.
    fn from_pnpm(root: &Path, config_path: &Path) -> Result<Self> {
        let content = fs::read_to_string(config_path)
            .map_err(|e| TenetError::parse_error(config_path, format!("Failed to read: {}", e)))?;

        let workspace: PnpmWorkspace = serde_yaml::from_str(&content).map_err(|e| {
            TenetError::parse_error(config_path, format!("Failed to parse YAML: {}", e))
        })?;

        let patterns = workspace.packages.unwrap_or_default();
        let packages = Self::discover_packages(root, &patterns)?;

        Ok(WorkspaceInfo {
            root: root.to_path_buf(),
            manager: WorkspaceManager::Pnpm,
            packages,
        })
    }

    /// Parse npm/yarn workspace configuration from package.json.
    fn from_package_json(root: &Path, config_path: &Path) -> Result<Option<Self>> {
        let content = fs::read_to_string(config_path)
            .map_err(|e| TenetError::parse_error(config_path, format!("Failed to read: {}", e)))?;

        let package: PackageJson = serde_json::from_str(&content).map_err(|e| {
            TenetError::parse_error(config_path, format!("Failed to parse JSON: {}", e))
        })?;

        let patterns = match package.workspaces {
            Some(WorkspacesField::Array(patterns)) => patterns,
            Some(WorkspacesField::Object { packages }) => packages,
            None => return Ok(None),
        };

        let packages = Self::discover_packages(root, &patterns)?;

        // Determine if this is npm or yarn based on lock file
        let manager = if root.join("yarn.lock").exists() {
            WorkspaceManager::Yarn
        } else {
            WorkspaceManager::Npm
        };

        Ok(Some(WorkspaceInfo {
            root: root.to_path_buf(),
            manager,
            packages,
        }))
    }

    /// Discover packages matching the given glob patterns.
    fn discover_packages(
        root: &Path,
        patterns: &[String],
    ) -> Result<HashMap<String, WorkspacePackage>> {
        debug!(pattern_count = patterns.len(), "Discovering packages");
        let mut package_jsons = Vec::new();

        let mut includes = Vec::new();
        let mut include_dirs = Vec::new();
        let mut excludes = Vec::new();
        for pattern in patterns {
            let (list, path) = match pattern.strip_prefix('!') {
                Some(path) => (&mut excludes, path),
                None => (&mut includes, pattern.as_str()),
            };
            let path = path.trim_start_matches("./").trim_end_matches('/');
            let glob = Pattern::new(&format!("{path}/package.json")).map_err(|error| {
                TenetError::parse_error(
                    root,
                    format!("Invalid workspace pattern {pattern}: {error}"),
                )
            })?;
            list.push(glob);
            if !pattern.starts_with('!') {
                include_dirs.push(path.split('/').collect::<Vec<_>>());
            }
        }

        // Only descend where a pattern can match: the root can hold large or
        // unreadable directories, such as a package manager's store.
        let can_contain_packages = |dir: &Path| {
            include_dirs.iter().any(|components| {
                for (depth, name) in dir.iter().enumerate() {
                    match components.get(depth) {
                        Some(&"**") => return true,
                        Some(component)
                            if Pattern::new(component)
                                .is_ok_and(|glob| glob.matches(&name.to_string_lossy())) => {}
                        _ => return false,
                    }
                }
                true
            })
        };

        let options = MatchOptions {
            require_literal_separator: true,
            ..Default::default()
        };
        let entries = walkdir::WalkDir::new(root)
            .into_iter()
            .filter_entry(|entry| {
                if entry.file_name() == "node_modules" || entry.file_name() == ".git" {
                    return false;
                }
                !entry.file_type().is_dir()
                    || can_contain_packages(entry.path().strip_prefix(root).unwrap_or(entry.path()))
            });
        for entry in entries {
            let entry = entry.map_err(|error| TenetError::read_dir(root, error.into()))?;
            if !entry.file_type().is_file() || entry.file_name() != "package.json" {
                continue;
            }
            let relative = entry.path().strip_prefix(root).unwrap_or(entry.path());
            let matches = |pattern: &Pattern| pattern.matches_path_with(relative, options);
            if !includes.iter().any(matches) || excludes.iter().any(matches) {
                continue;
            }
            package_jsons.push(entry.into_path());
        }

        let cloudflare_configs: Vec<_> = package_jsons
            .iter()
            .filter_map(|path| find_wrangler_config(path.parent()?))
            .filter(|path| is_cloudflare_config(path))
            .collect();
        let cloudflare_configs = load_cloudflare_configs(&cloudflare_configs)?;

        let mut packages = HashMap::new();
        for package_json in package_jsons {
            if let Some(pkg) = Self::parse_package(&package_json, root, &cloudflare_configs)? {
                packages.insert(pkg.name.clone(), pkg);
            }
        }

        info!(package_count = packages.len(), "Discovered packages");
        Ok(packages)
    }

    /// Parse a single package from its package.json.
    fn parse_package(
        package_json_path: &Path,
        workspace_root: &Path,
        cloudflare_configs: &HashMap<PathBuf, String>,
    ) -> Result<Option<WorkspacePackage>> {
        let content = fs::read_to_string(package_json_path).map_err(|e| {
            TenetError::parse_error(package_json_path, format!("Failed to read: {}", e))
        })?;

        let package: PackageJson = serde_json::from_str(&content).map_err(|e| {
            TenetError::parse_error(package_json_path, format!("Failed to parse JSON: {}", e))
        })?;

        let name = match package.name {
            Some(n) => n,
            None => return Ok(None), // Skip packages without names
        };

        let package_dir = package_json_path.parent().unwrap();
        let path = package_dir
            .strip_prefix(workspace_root)
            .unwrap_or(package_dir)
            .to_path_buf();

        // Determine entry point (prefer types > module > main)
        let entry_point = package
            .types
            .or(package.module)
            .or(package.main)
            .map(PathBuf::from);

        // Combine dependencies and devDependencies
        let mut dependencies = package.dependencies.unwrap_or_default();
        if let Some(dev_deps) = package.dev_dependencies {
            dependencies.extend(dev_deps);
        }

        // Check for wrangler config
        let config_path = find_wrangler_config(package_dir);
        let wrangler_config = match &config_path {
            Some(config_path) => match cloudflare_configs.get(config_path) {
                Some(json) => WranglerConfig::parse_cloudflare_json(json, config_path)?,
                None => WranglerConfig::parse_worker(config_path)?,
            },
            None => None,
        };

        Ok(Some(WorkspacePackage {
            name,
            path,
            entry_point,
            dependencies,
            is_worker: wrangler_config.is_some(),
            assets_only: config_path.is_some() && wrangler_config.is_none(),
            wrangler_config,
        }))
    }

    /// Get all worker packages (packages with wrangler config).
    pub fn worker_packages(&self) -> Vec<&WorkspacePackage> {
        self.packages.values().filter(|p| p.is_worker).collect()
    }

    /// Get all shared packages (packages without wrangler config).
    pub fn shared_packages(&self) -> Vec<&WorkspacePackage> {
        self.packages.values().filter(|p| !p.is_worker).collect()
    }

    /// Get a package by name.
    pub fn get_package(&self, name: &str) -> Option<&WorkspacePackage> {
        self.packages.get(name)
    }

    /// Get the absolute path for a package.
    pub fn package_path(&self, package: &WorkspacePackage) -> PathBuf {
        self.root.join(&package.path)
    }

    pub fn package_paths_by_name(&self) -> FxHashMap<String, PathBuf> {
        self.packages
            .values()
            .map(|package| (package.name.clone(), self.package_path(package)))
            .collect()
    }

    /// Resolve a workspace package import to its source path.
    ///
    /// Given an import like "@myorg/shared", returns the absolute path
    /// to the package's entry point (or src/index.ts as fallback).
    pub fn resolve_package_import(&self, package_name: &str) -> Option<PathBuf> {
        let package = self.packages.get(package_name)?;
        let package_dir = self.root.join(&package.path);

        // Try explicit entry point first
        if let Some(entry) = &package.entry_point {
            let entry_path = package_dir.join(entry);
            if entry_path.exists() {
                return Some(entry_path);
            }
        }

        // Try common entry points
        for entry in &[
            "src/index.ts",
            "src/index.tsx",
            "index.ts",
            "index.tsx",
            "src/main.ts",
            "src/lib.ts",
        ] {
            let path = package_dir.join(entry);
            if path.exists() {
                return Some(path);
            }
        }

        None
    }

    /// Find which packages depend on a given package.
    pub fn find_dependents(&self, package_name: &str) -> Vec<&WorkspacePackage> {
        self.packages
            .values()
            .filter(|p| p.dependencies.contains_key(package_name))
            .collect()
    }
}

/// Discover worker packages in a directory (without full workspace detection).
///
/// This is used when analyzing a single directory that might contain
/// multiple wrangler configs.
pub fn discover_worker_packages(root: &Path) -> Result<Vec<WorkerPackage>> {
    let configs = find_wrangler_configs(root);
    let mut workers = Vec::new();

    for config_path in configs {
        let config = WranglerConfig::parse(&config_path)?;
        let package_dir = config_path.parent().unwrap();

        // Try to get package name from package.json, then wrangler config
        let name = get_package_name(package_dir)
            .or(config.name.clone())
            .unwrap_or_else(|| "unknown".to_string());

        let path = package_dir
            .strip_prefix(root)
            .unwrap_or(package_dir)
            .to_path_buf();

        workers.push(WorkerPackage { name, path, config });
    }

    Ok(workers)
}

/// Get package name from package.json in a directory.
fn get_package_name(dir: &Path) -> Option<String> {
    let package_json = dir.join("package.json");
    let content = fs::read_to_string(package_json).ok()?;
    let package: PackageJson = serde_json::from_str(&content).ok()?;
    package.name
}

/// Check if a directory is a monorepo (has workspace configuration).
pub fn is_monorepo(dir: &Path) -> bool {
    // Check for pnpm workspace
    if dir.join("pnpm-workspace.yaml").exists() {
        return true;
    }

    // Check for package.json with workspaces
    let package_json = dir.join("package.json");
    if package_json.exists() {
        if let Ok(content) = fs::read_to_string(&package_json) {
            if let Ok(pkg) = serde_json::from_str::<PackageJson>(&content) {
                if pkg.workspaces.is_some() {
                    return true;
                }
            }
        }
    }

    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, File};
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

    fn create_temp_dir() -> PathBuf {
        let counter = TEST_COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "tenet_test_{}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            counter
        ));
        // Clean up any existing directory first
        fs::remove_dir_all(&dir).ok();
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn cleanup_temp_dir(dir: &Path) {
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn test_detect_pnpm_workspace() {
        let temp_dir = create_temp_dir();

        // Create pnpm-workspace.yaml
        let mut workspace_file = File::create(temp_dir.join("pnpm-workspace.yaml")).unwrap();
        writeln!(workspace_file, "packages:\n  - 'packages/*'").unwrap();

        // Create a package
        let pkg_dir = temp_dir.join("packages/api");
        fs::create_dir_all(&pkg_dir).unwrap();
        let mut pkg_json = File::create(pkg_dir.join("package.json")).unwrap();
        writeln!(
            pkg_json,
            r#"{{"name": "@myorg/api", "main": "src/index.ts"}}"#
        )
        .unwrap();

        let workspace = WorkspaceInfo::detect(&temp_dir).unwrap();
        assert!(workspace.is_some());
        let workspace = workspace.unwrap();

        assert_eq!(workspace.manager, WorkspaceManager::Pnpm);
        assert!(workspace.packages.contains_key("@myorg/api"));

        cleanup_temp_dir(&temp_dir);
    }

    #[test]
    fn test_detect_npm_workspace() {
        let temp_dir = create_temp_dir();

        // Create package.json with workspaces
        let mut pkg_json = File::create(temp_dir.join("package.json")).unwrap();
        writeln!(pkg_json, r#"{{"workspaces": ["packages/*"]}}"#).unwrap();

        // Create a package
        let pkg_dir = temp_dir.join("packages/shared");
        fs::create_dir_all(&pkg_dir).unwrap();
        let mut child_pkg = File::create(pkg_dir.join("package.json")).unwrap();
        writeln!(
            child_pkg,
            r#"{{"name": "@myorg/shared", "types": "dist/index.d.ts"}}"#
        )
        .unwrap();

        let workspace = WorkspaceInfo::detect(&temp_dir).unwrap();
        assert!(workspace.is_some());
        let workspace = workspace.unwrap();

        assert_eq!(workspace.manager, WorkspaceManager::Npm);
        assert!(workspace.packages.contains_key("@myorg/shared"));

        cleanup_temp_dir(&temp_dir);
    }

    #[test]
    fn test_detect_yarn_workspace() {
        let temp_dir = create_temp_dir();

        // Create package.json with workspaces
        let mut pkg_json = File::create(temp_dir.join("package.json")).unwrap();
        writeln!(
            pkg_json,
            r#"{{"workspaces": {{"packages": ["packages/*"]}}}}"#
        )
        .unwrap();

        // Create yarn.lock to indicate yarn
        File::create(temp_dir.join("yarn.lock")).unwrap();

        // Create a package
        let pkg_dir = temp_dir.join("packages/utils");
        fs::create_dir_all(&pkg_dir).unwrap();
        let mut child_pkg = File::create(pkg_dir.join("package.json")).unwrap();
        writeln!(child_pkg, r#"{{"name": "@myorg/utils"}}"#).unwrap();

        let workspace = WorkspaceInfo::detect(&temp_dir).unwrap();
        assert!(workspace.is_some());
        let workspace = workspace.unwrap();

        assert_eq!(workspace.manager, WorkspaceManager::Yarn);

        cleanup_temp_dir(&temp_dir);
    }

    #[test]
    fn test_worker_package_detection() {
        let temp_dir = create_temp_dir();

        // Create pnpm workspace
        let mut workspace_file = File::create(temp_dir.join("pnpm-workspace.yaml")).unwrap();
        writeln!(workspace_file, "packages:\n  - 'packages/*'").unwrap();

        // Create worker package with wrangler.toml
        let worker_dir = temp_dir.join("packages/api-worker");
        fs::create_dir_all(&worker_dir).unwrap();
        let mut pkg_json = File::create(worker_dir.join("package.json")).unwrap();
        writeln!(pkg_json, r#"{{"name": "@myorg/api-worker"}}"#).unwrap();
        let mut wrangler = File::create(worker_dir.join("wrangler.toml")).unwrap();
        writeln!(wrangler, "name = \"api-worker\"\nmain = \"src/index.ts\"").unwrap();

        // Create shared package without wrangler config
        let shared_dir = temp_dir.join("packages/shared");
        fs::create_dir_all(&shared_dir).unwrap();
        let mut shared_pkg = File::create(shared_dir.join("package.json")).unwrap();
        writeln!(shared_pkg, r#"{{"name": "@myorg/shared"}}"#).unwrap();

        let workspace = WorkspaceInfo::detect(&temp_dir).unwrap().unwrap();

        let workers = workspace.worker_packages();
        let shared = workspace.shared_packages();

        assert_eq!(workers.len(), 1);
        assert_eq!(shared.len(), 1);
        assert_eq!(workers[0].name, "@myorg/api-worker");
        assert_eq!(shared[0].name, "@myorg/shared");

        cleanup_temp_dir(&temp_dir);
    }

    #[test]
    fn test_is_monorepo() {
        let temp_dir = create_temp_dir();

        // Initially not a monorepo
        assert!(!is_monorepo(&temp_dir));

        // Add pnpm-workspace.yaml
        File::create(temp_dir.join("pnpm-workspace.yaml")).unwrap();
        assert!(is_monorepo(&temp_dir));

        cleanup_temp_dir(&temp_dir);
    }
}
