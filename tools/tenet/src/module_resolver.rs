//! Module resolution using oxc_resolver.
//!
//! This module provides TypeScript module resolution with support for:
//! - tsconfig.json `paths` aliases
//! - `baseUrl` resolution
//! - Node module resolution (for dependencies in node_modules)
//! - Monorepo project references
//! - Workspace package resolution (@org/package)

use oxc_resolver::{
    Resolution, ResolveError, ResolveOptions, Resolver, TsconfigDiscovery, TsconfigOptions,
    TsconfigReferences,
};
use rustc_hash::FxHashMap;
use std::path::{Path, PathBuf};
use tracing::{instrument, trace};

/// Wrapper around oxc_resolver for TypeScript module resolution.
pub struct ModuleResolver {
    resolver: Resolver,
    /// The project root directory (where tsconfig.json is or base/head dir)
    project_root: PathBuf,
    /// Workspace package name -> path mapping for monorepo support
    workspace_packages: FxHashMap<String, PathBuf>,
}

impl ModuleResolver {
    /// Create a new ModuleResolver with optional tsconfig.json path.
    ///
    /// If `tsconfig_path` is provided, it will be used directly.
    /// Otherwise, tsconfig.json will be auto-detected by walking up from
    /// the project root.
    pub fn new(project_root: &Path, tsconfig_path: Option<&Path>) -> Self {
        Self {
            resolver: Resolver::new(Self::type_options(tsconfig_path)),
            project_root: project_root.to_path_buf(),
            workspace_packages: FxHashMap::default(),
        }
    }

    /// Create a resolver that finds the code a Worker runs instead of its types.
    pub fn for_runtime(
        project_root: &Path,
        tsconfig_path: Option<&Path>,
        workspace_packages: FxHashMap<String, PathBuf>,
    ) -> Self {
        let options = ResolveOptions {
            condition_names: vec!["workerd".into(), "import".into(), "default".into()],
            main_fields: vec!["module".into(), "main".into()],
            extensions: [".ts", ".tsx", ".js", ".jsx"].map(String::from).to_vec(),
            extension_alias: [(".js", ".ts"), (".jsx", ".tsx"), (".mjs", ".mts")]
                .map(|(output, source)| (output.into(), vec![source.into(), output.into()]))
                .to_vec(),
            ..Self::type_options(tsconfig_path)
        };
        Self {
            resolver: Resolver::new(options),
            project_root: project_root.to_path_buf(),
            workspace_packages,
        }
    }

    fn type_options(tsconfig_path: Option<&Path>) -> ResolveOptions {
        ResolveOptions {
            // TypeScript file extensions
            extensions: vec![
                ".ts".into(),
                ".tsx".into(),
                ".d.ts".into(),
                ".js".into(),
                ".jsx".into(),
            ],
            extension_alias: vec![
                // Emitted declarations can retain source extensions even when only .d.ts files ship.
                (".ts".into(), vec![".ts".into(), ".d.ts".into()]),
                (".tsx".into(), vec![".tsx".into(), ".d.ts".into()]),
                (
                    ".js".into(),
                    vec![".ts".into(), ".tsx".into(), ".d.ts".into(), ".js".into()],
                ),
                (".jsx".into(), vec![".tsx".into(), ".jsx".into()]),
            ],
            // Enable tsconfig resolution
            tsconfig: Some(tsconfig_path.map_or_else(
                || TsconfigDiscovery::Auto,
                |path| {
                    TsconfigDiscovery::Manual(TsconfigOptions {
                        config_file: path.to_path_buf(),
                        references: TsconfigReferences::Auto,
                    })
                },
            )),
            // Standard Node.js condition names for ESM
            condition_names: vec![
                "types".into(),
                "import".into(),
                "node".into(),
                "default".into(),
            ],
            // Look for main fields in package.json
            main_fields: vec![
                "types".into(),
                "typings".into(),
                "module".into(),
                "main".into(),
            ],
            ..ResolveOptions::default()
        }
    }

    /// Create a new ModuleResolver with workspace package mappings.
    ///
    /// This enables resolution of workspace packages like `@org/shared`
    /// to their source paths within the monorepo.
    pub fn with_workspace_packages(
        project_root: &Path,
        tsconfig_path: Option<&Path>,
        packages: FxHashMap<String, PathBuf>,
    ) -> Self {
        let mut resolver = Self::new(project_root, tsconfig_path);
        resolver.workspace_packages = packages;
        resolver
    }

    pub(crate) fn with_packages(&self, workspace_packages: FxHashMap<String, PathBuf>) -> Self {
        Self {
            resolver: self
                .resolver
                .clone_with_options(self.resolver.options().clone()),
            project_root: self.project_root.clone(),
            workspace_packages,
        }
    }

    /// Add a workspace package mapping.
    pub fn add_workspace_package(&mut self, name: String, path: PathBuf) {
        self.workspace_packages.insert(name, path);
    }

    /// Check if a specifier is a workspace package.
    pub fn is_workspace_package(&self, specifier: &str) -> bool {
        self.workspace_packages.contains_key(specifier)
    }

    /// Get the path for a workspace package.
    pub fn get_workspace_package_path(&self, specifier: &str) -> Option<&PathBuf> {
        self.workspace_packages.get(specifier)
    }

    /// Resolve an import specifier to an absolute file path.
    ///
    /// # Arguments
    /// * `from_file` - The file containing the import statement
    /// * `specifier` - The import specifier (e.g., "./foo", "@app/bar", "lodash")
    ///
    /// # Returns
    /// The resolved absolute path, or None if resolution fails.
    #[instrument(level = "trace", skip(self), fields(from = %from_file.display(), specifier = %specifier))]
    pub fn resolve(&self, from_file: &Path, specifier: &str) -> Option<PathBuf> {
        // First, check if this is a workspace package
        if let Some(pkg_path) = self.workspace_packages.get(specifier) {
            trace!("Matched workspace package");
            // Try to find entry point in the package
            return self.resolve_workspace_package_entry(pkg_path);
        }

        // Check for scoped package imports like @org/pkg/subpath
        if specifier.starts_with('@') {
            if let Some((pkg_name, subpath)) = split_scoped_import(specifier) {
                if let Some(pkg_path) = self.workspace_packages.get(pkg_name) {
                    trace!(pkg_name = %pkg_name, subpath = %subpath, "Matched scoped workspace package");
                    // Resolve the subpath within the package
                    let full_path = pkg_path.join(subpath);
                    if let Some(resolved) = self.try_resolve_file(&full_path) {
                        return Some(resolved);
                    }
                }
            }
        }

        match self.resolve_with_info(from_file, specifier) {
            Ok(resolution) => {
                let resolved = resolution.full_path().to_path_buf();
                trace!(resolved = %resolved.display(), "Resolved via oxc_resolver");
                Some(resolved)
            }
            Err(e) => {
                trace!(error = ?e, "Resolution failed");
                None
            }
        }
    }

    /// Resolve entry point for a workspace package.
    fn resolve_workspace_package_entry(&self, pkg_path: &Path) -> Option<PathBuf> {
        // Try common entry points
        let entry_points = [
            "src/index.ts",
            "src/index.tsx",
            "index.ts",
            "index.tsx",
            "src/main.ts",
            "src/lib.ts",
        ];

        for entry in &entry_points {
            let path = pkg_path.join(entry);
            if path.exists() {
                return Some(path);
            }
        }

        // Try to read package.json for entry point
        let pkg_json = pkg_path.join("package.json");
        if pkg_json.exists() {
            if let Ok(content) = std::fs::read_to_string(&pkg_json) {
                if let Ok(json) = serde_json::from_str::<serde_json::Value>(&content) {
                    // Try types, module, main fields
                    for field in &["types", "module", "main"] {
                        if let Some(entry) = json.get(field).and_then(|v| v.as_str()) {
                            let path = pkg_path.join(entry);
                            if let Some(resolved) = self.try_resolve_file(&path) {
                                return Some(resolved);
                            }
                        }
                    }
                }
            }
        }

        None
    }

    /// Try to resolve a file path, checking for TypeScript extensions.
    fn try_resolve_file(&self, path: &Path) -> Option<PathBuf> {
        if path.exists() {
            return Some(path.to_path_buf());
        }

        // Try adding extensions
        let extensions = [".ts", ".tsx", ".d.ts", ".js", ".jsx"];
        for ext in &extensions {
            let with_ext = path.with_extension(ext.trim_start_matches('.'));
            if with_ext.exists() {
                return Some(with_ext);
            }
        }

        // Try as directory with index
        if path.is_dir() {
            for ext in &extensions {
                let index = path.join(format!("index{}", ext));
                if index.exists() {
                    return Some(index);
                }
            }
        }

        None
    }

    /// Resolve an import specifier and return detailed resolution info.
    ///
    /// This is useful when you need to know whether the resolved file
    /// is from node_modules, which package it belongs to, etc.
    pub fn resolve_with_info(
        &self,
        from_file: &Path,
        specifier: &str,
    ) -> Result<Resolution, ResolveError> {
        // Automatic tsconfig discovery requires the importing file, not its directory.
        self.resolver.resolve_file(from_file, specifier)
    }

    /// Check if a resolved path is inside node_modules.
    pub fn is_in_node_modules(path: &Path) -> bool {
        path.components().any(|c| c.as_os_str() == "node_modules")
    }

    /// Get the package name from a node_modules path.
    ///
    /// For example:
    /// - `/project/node_modules/lodash/index.d.ts` -> Some("lodash")
    /// - `/project/node_modules/@types/node/index.d.ts` -> Some("@types/node")
    pub fn get_package_name(path: &Path) -> Option<String> {
        let mut components = path.components().peekable();

        // Find node_modules in path
        while let Some(component) = components.next() {
            if component.as_os_str() == "node_modules" {
                // Next component is the package name (or scope)
                if let Some(next) = components.next() {
                    let name = next.as_os_str().to_string_lossy();
                    if name.starts_with('@') {
                        // Scoped package: @scope/package
                        if let Some(pkg) = components.next() {
                            return Some(format!("{}/{}", name, pkg.as_os_str().to_string_lossy()));
                        }
                    } else {
                        return Some(name.to_string());
                    }
                }
            }
        }
        None
    }

    /// Get the project root directory.
    pub fn project_root(&self) -> &Path {
        &self.project_root
    }

    /// Convert an absolute path to a path relative to the project root.
    pub fn to_relative_path(&self, absolute_path: &Path) -> PathBuf {
        absolute_path
            .strip_prefix(&self.project_root)
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|_| absolute_path.to_path_buf())
    }
}

impl std::fmt::Debug for ModuleResolver {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ModuleResolver")
            .field("project_root", &self.project_root)
            .field(
                "workspace_packages",
                &self.workspace_packages.keys().collect::<Vec<_>>(),
            )
            .finish()
    }
}

/// Split a scoped package import into package name and subpath.
/// e.g., "@org/pkg/subpath" -> Some(("@org/pkg", "subpath"))
fn split_scoped_import(specifier: &str) -> Option<(&str, &str)> {
    if !specifier.starts_with('@') {
        return None;
    }

    let mut parts = specifier.splitn(3, '/');
    let scope = parts.next()?; // @org
    let pkg = parts.next()?; // pkg
    let subpath = parts.next(); // subpath (optional)

    if let Some(sub) = subpath {
        let pkg_name_end = scope.len() + 1 + pkg.len(); // @org/pkg
        Some((&specifier[..pkg_name_end], sub))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_in_node_modules() {
        assert!(ModuleResolver::is_in_node_modules(Path::new(
            "/project/node_modules/lodash/index.d.ts"
        )));
        assert!(ModuleResolver::is_in_node_modules(Path::new(
            "/project/node_modules/@types/node/index.d.ts"
        )));
        assert!(!ModuleResolver::is_in_node_modules(Path::new(
            "/project/src/utils.ts"
        )));
    }

    #[test]
    fn test_get_package_name() {
        assert_eq!(
            ModuleResolver::get_package_name(Path::new("/project/node_modules/lodash/index.d.ts")),
            Some("lodash".to_string())
        );
        assert_eq!(
            ModuleResolver::get_package_name(Path::new(
                "/project/node_modules/@types/node/index.d.ts"
            )),
            Some("@types/node".to_string())
        );
        assert_eq!(
            ModuleResolver::get_package_name(Path::new(
                "/project/node_modules/@cloudflare/workers-types/index.d.ts"
            )),
            Some("@cloudflare/workers-types".to_string())
        );
        assert_eq!(
            ModuleResolver::get_package_name(Path::new("/project/src/utils.ts")),
            None
        );
    }

    #[test]
    fn test_resolve_node_modules_package() {
        // This test requires the external_types fixture to exist
        let fixture_path = Path::new("tests/fixtures/external_types/base");
        if !fixture_path.exists() {
            eprintln!("Skipping test - fixture doesn't exist");
            return;
        }

        let tsconfig = fixture_path.join("tsconfig.json");
        let resolver = ModuleResolver::new(fixture_path, Some(tsconfig.as_path()));

        let from_file = fixture_path.join("worker.ts");
        let result = resolver.resolve(&from_file, "@cloudflare/workers-types");

        eprintln!("Resolved @cloudflare/workers-types: {:?}", result);
        assert!(result.is_some(), "Should resolve @cloudflare/workers-types");

        let resolved_path = result.unwrap();
        assert!(
            ModuleResolver::is_in_node_modules(&resolved_path),
            "Resolved path should be in node_modules: {:?}",
            resolved_path
        );
    }
}
