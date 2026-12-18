//! Cross-package type usage tracking and service binding impact analysis.
//!
//! This module handles:
//! - Tracking which packages define types used in JSRPC signatures
//! - Analyzing service bindings to detect cross-worker breaking changes
//! - Correlating breaking changes with call sites in callers
//! - Generating service binding impact reports

use rustc_hash::{FxHashMap, FxHashSet};
use tracing::{debug, trace};

use crate::types::{
    BreakingChange, CallerDetectionResult, ClassDefinition, ForwardsBreakingChange,
    ForwardsCompatImpact, PackageResult, RpcCallSite, ServiceBindingImpact,
};
use crate::workspace::WorkspaceInfo;
use crate::wrangler::ServiceBinding;

/// Analyze service binding impacts based on breaking changes in callee packages.
///
/// For each service binding in the workspace, check if the target worker has
/// any breaking changes that would affect callers.
///
/// # Arguments
/// * `workspace` - Workspace information with package metadata
/// * `package_results` - Breaking change results for each package
/// * `env` - Optional environment name (e.g., "staging", "production")
///
/// # Returns
/// List of service binding impacts (without call site correlation)
pub fn analyze_service_binding_impacts(
    workspace: &WorkspaceInfo,
    package_results: &[PackageResult],
    env: Option<&str>,
) -> Vec<ServiceBindingImpact> {
    analyze_service_binding_impacts_with_callers(
        workspace,
        package_results,
        &FxHashMap::default(),
        env,
    )
}

/// Analyze service binding impacts with caller detection results.
///
/// This enhanced version correlates breaking changes with detected call sites
/// in the caller packages, providing precise impact information.
///
/// Checks both:
/// - Service bindings (`[[services]]` in wrangler.toml)
/// - Durable object bindings with external `script_name` (`[durable_objects]` bindings)
///
/// # Arguments
/// * `workspace` - Workspace information with package metadata
/// * `package_results` - Breaking change results for each package
/// * `caller_results` - Call site detection results for each caller package
/// * `env` - Optional environment name (e.g., "staging", "production")
///
/// # Returns
/// List of service binding impacts with affected call sites populated
pub fn analyze_service_binding_impacts_with_callers(
    workspace: &WorkspaceInfo,
    package_results: &[PackageResult],
    caller_results: &FxHashMap<String, CallerDetectionResult>,
    env: Option<&str>,
) -> Vec<ServiceBindingImpact> {
    let mut impacts = Vec::new();

    // Build a map of worker name -> package result
    let mut worker_results: FxHashMap<&str, &PackageResult> = FxHashMap::default();
    for result in package_results {
        // Map both the package name and worker name to the result
        worker_results.insert(&result.package_name, result);
    }

    // A binding may refer to the environment-specific worker name rather than
    // the package name. Both must lead to the same set of RPC classes.
    let mut worker_name_to_package: FxHashMap<String, &str> = FxHashMap::default();
    for pkg in workspace.packages.values() {
        if let Some(config) = &pkg.wrangler_config {
            // Register base/default name
            if !config.default_env.effective_name.is_empty() {
                worker_name_to_package.insert(config.default_env.effective_name.clone(), &pkg.name);
            }

            // Register all environment-specific names
            for env_config in config.environments.values() {
                if !env_config.effective_name.is_empty() {
                    worker_name_to_package.insert(env_config.effective_name.clone(), &pkg.name);
                }
            }
        }
    }

    debug!(
        worker_name_count = worker_name_to_package.len(),
        "Built worker name to package map"
    );
    for (worker_name, pkg_name) in &worker_name_to_package {
        trace!(worker_name, pkg_name, "Worker name mapping");
    }

    // For each worker package, check its service bindings and DO bindings
    for caller_pkg in workspace.packages.values() {
        if !caller_pkg.is_worker {
            continue;
        }

        let Some(config) = &caller_pkg.wrangler_config else {
            continue;
        };

        // Get caller detection result for this package (if available)
        let caller_detection = caller_results.get(&caller_pkg.name);

        // Collect all environment configs to check along with their names
        // If a specific env is requested, only check that one
        // Otherwise, check all environments (base + all named envs)
        let env_configs_to_check: Vec<(Option<&str>, &crate::wrangler::EnvironmentConfig)> =
            match env {
                Some(env_name) => vec![(Some(env_name), config.get_env_config(Some(env_name)))],
                None => {
                    // Check all environments: base config + all named environments
                    let mut configs: Vec<(Option<&str>, &crate::wrangler::EnvironmentConfig)> =
                        vec![(None, &config.default_env)];
                    for (env_name, env_config) in &config.environments {
                        configs.push((Some(env_name.as_str()), env_config));
                    }
                    configs
                }
            };

        // Track which (binding_name, callee_package, change, env) we've already added
        // to avoid duplicates when checking multiple environments
        let mut seen_impacts: std::collections::HashSet<(String, String, String, Option<String>)> =
            std::collections::HashSet::new();

        for (env_name, env_config) in env_configs_to_check {
            // Check service bindings
            for service_binding in &env_config.services {
                // Find the target worker package
                let callee_pkg_name = resolve_service_target(
                    &service_binding.service,
                    &worker_name_to_package,
                    workspace,
                );

                let Some(callee_name) = callee_pkg_name else {
                    continue;
                };

                // Check if the callee has any breaking changes
                let Some(callee_result) = worker_results.get(callee_name.as_str()) else {
                    continue;
                };

                // Each breaking change in the callee potentially impacts the caller
                for change in &callee_result.breaking_changes {
                    let impact_key = (
                        service_binding.binding.clone(),
                        callee_name.clone(),
                        format!("{:?}", change),
                        env_name.map(String::from),
                    );
                    if seen_impacts.contains(&impact_key) {
                        continue;
                    }
                    seen_impacts.insert(impact_key);

                    // Find matching call sites in the caller
                    let affected_call_sites = find_affected_call_sites(
                        caller_detection,
                        &service_binding.binding,
                        change.method_name(),
                    );

                    impacts.push(ServiceBindingImpact {
                        caller_package: caller_pkg.name.clone(),
                        callee_package: callee_name.clone(),
                        binding_name: service_binding.binding.clone(),
                        breaking_change: change.clone(),
                        affected_call_sites,
                        environment: env_name.map(String::from),
                    });
                }
            }

            // Check durable object bindings with external script_name
            if let Some(do_config) = &env_config.durable_objects {
                for do_binding in &do_config.bindings {
                    // Only process DO bindings that reference external workers
                    let Some(script_name) = &do_binding.script_name else {
                        continue;
                    };

                    trace!(
                        caller = %caller_pkg.name,
                        binding = %do_binding.name,
                        class_name = %do_binding.class_name,
                        script_name = %script_name,
                        "Processing external DO binding"
                    );

                    // Find the target worker package
                    let callee_pkg_name =
                        resolve_service_target(script_name, &worker_name_to_package, workspace);

                    let Some(callee_name) = callee_pkg_name else {
                        trace!(
                            script_name = %script_name,
                            "Could not resolve script_name to package"
                        );
                        continue;
                    };

                    trace!(
                        script_name = %script_name,
                        resolved_package = %callee_name,
                        "Resolved script_name to package"
                    );

                    // Check if the callee has any breaking changes
                    let Some(callee_result) = worker_results.get(callee_name.as_str()) else {
                        continue;
                    };

                    // Filter breaking changes to only those for the specific DO class
                    for change in &callee_result.breaking_changes {
                        // Only include changes for the DO class this binding references
                        if change.class_name() != do_binding.class_name {
                            continue;
                        }

                        let impact_key = (
                            do_binding.name.clone(),
                            callee_name.clone(),
                            format!("{:?}", change),
                            env_name.map(String::from),
                        );
                        if seen_impacts.contains(&impact_key) {
                            continue;
                        }
                        seen_impacts.insert(impact_key);

                        // Find matching call sites in the caller
                        let affected_call_sites = find_affected_call_sites(
                            caller_detection,
                            &do_binding.name,
                            change.method_name(),
                        );

                        impacts.push(ServiceBindingImpact {
                            caller_package: caller_pkg.name.clone(),
                            callee_package: callee_name.clone(),
                            binding_name: do_binding.name.clone(),
                            breaking_change: change.clone(),
                            affected_call_sites,
                            environment: env_name.map(String::from),
                        });
                    }
                }
            }
        }
    }

    impacts
}

/// Find call sites in a caller that match a specific binding and method.
/// Returns an empty list if method_name is None (type definition changes don't have call sites).
fn find_affected_call_sites(
    caller_detection: Option<&CallerDetectionResult>,
    binding_name: &str,
    method_name: Option<&str>,
) -> Vec<RpcCallSite> {
    let Some(detection) = caller_detection else {
        return Vec::new();
    };

    // Type definition changes don't have a method name, so no call sites match
    let Some(method) = method_name else {
        return Vec::new();
    };

    detection
        .call_sites
        .iter()
        .filter(|site| site.binding_name == binding_name && site.callee_method == method)
        .cloned()
        .collect()
}

/// Resolve a service target name to a package name.
///
/// Service bindings reference workers by their effective name (from wrangler config).
/// This function maps that back to the package name.
fn resolve_service_target(
    service_name: &str,
    worker_name_to_package: &FxHashMap<String, &str>,
    workspace: &WorkspaceInfo,
) -> Option<String> {
    // First, try direct lookup by worker name (already env-aware from caller)
    if let Some(&pkg_name) = worker_name_to_package.get(service_name) {
        return Some(pkg_name.to_string());
    }

    // Try matching package name directly
    if workspace.packages.contains_key(service_name) {
        return Some(service_name.to_string());
    }

    // Note: We don't need to check wrangler config names here because
    // the worker_name_to_package map already includes env-aware effective names
    // from the caller (analyze_service_binding_impacts)

    None
}

/// Information about where a type was originally defined.
#[derive(Debug, Clone)]
pub struct TypeOriginInfo {
    /// Package name where the type is defined
    pub package_name: String,
    /// File path within the package
    pub file_path: String,
    /// Name of the type
    pub type_name: String,
}

/// Tracks type origins across packages for attribution.
#[derive(Debug, Default)]
pub struct TypeOriginTracker {
    /// Map of type name -> origin info
    origins: FxHashMap<String, TypeOriginInfo>,
}

impl TypeOriginTracker {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a type's origin.
    pub fn register(&mut self, type_name: &str, package_name: &str, file_path: &str) {
        self.origins.insert(
            type_name.to_string(),
            TypeOriginInfo {
                package_name: package_name.to_string(),
                file_path: file_path.to_string(),
                type_name: type_name.to_string(),
            },
        );
    }

    /// Get the origin of a type.
    pub fn get_origin(&self, type_name: &str) -> Option<&TypeOriginInfo> {
        self.origins.get(type_name)
    }

    /// Check if a type originates from a specific package.
    pub fn is_from_package(&self, type_name: &str, package_name: &str) -> bool {
        self.origins
            .get(type_name)
            .map(|o| o.package_name == package_name)
            .unwrap_or(false)
    }
}

/// Enhance a breaking change with package attribution.
pub fn attribute_breaking_change(
    change: BreakingChange,
    package_name: &str,
    _type_tracker: &TypeOriginTracker,
) -> BreakingChange {
    change.with_package_name(Some(package_name.to_string()))
}

/// Get service bindings for a package from its wrangler config.
pub fn get_package_services(
    workspace: &WorkspaceInfo,
    package_name: &str,
    env: Option<&str>,
) -> Vec<ServiceBinding> {
    workspace
        .packages
        .get(package_name)
        .and_then(|pkg| pkg.wrangler_config.as_ref())
        .map(|config| config.get_services(env).to_vec())
        .unwrap_or_default()
}

/// The visitor records declared methods only, so empty subclasses need their parents
/// for forwards checks. This does not cover other packages or backwards comparisons.
fn collect_effective_method_names(
    class: &ClassDefinition,
    by_name: &FxHashMap<&str, &ClassDefinition>,
) -> FxHashSet<String> {
    let mut names = FxHashSet::default();
    let mut visited: FxHashSet<String> = FxHashSet::default();
    let mut current = Some(class);

    while let Some(cls) = current {
        // Guard against inheritance cycles.
        if !visited.insert(cls.name.clone()) {
            break;
        }

        for method in &cls.methods {
            names.insert(method.name.clone());
        }

        // Follow the direct parent, if it is another extracted class in this package.
        // `extends_name` falls back to the framework base name (e.g. "DurableObject")
        // when there is no named user superclass; those are absent from `by_name`,
        // which naturally terminates the walk.
        current = by_name.get(cls.extends_name.as_str()).copied();
    }

    names
}

/// Analyze forwards compatibility impacts.
///
/// Detects when new callers (HEAD version) call methods that don't exist in the
/// base implementation. This catches issues during gradual rollouts where new
/// caller code may run against old service implementations.
///
/// # Arguments
/// * `base_workspace` - Workspace information for the base (old) version
/// * `head_workspace` - Workspace information for the head (new) version
/// * `base_classes_by_package` - Classes extracted from base version, keyed by package name
/// * `caller_results` - Call site detection results for each caller package (from HEAD)
/// * `env` - Optional environment name
///
/// # Returns
/// List of forwards compatibility impacts
pub fn analyze_forwards_compat_impacts(
    base_workspace: &WorkspaceInfo,
    head_workspace: &WorkspaceInfo,
    base_classes_by_package: &FxHashMap<String, Vec<ClassDefinition>>,
    caller_results: &FxHashMap<String, CallerDetectionResult>,
    env: Option<&str>,
) -> Vec<ForwardsCompatImpact> {
    let mut impacts = Vec::new();

    // Build worker name -> package name mapping for both base and head
    // This allows resolving service/DO bindings that reference workers by name
    let mut worker_name_to_package: FxHashMap<String, &str> = FxHashMap::default();
    for pkg in head_workspace.packages.values() {
        if let Some(config) = &pkg.wrangler_config {
            // Register base/default name
            if !config.default_env.effective_name.is_empty() {
                worker_name_to_package.insert(config.default_env.effective_name.clone(), &pkg.name);
            }
            // Register all environment-specific names
            for env_config in config.environments.values() {
                if !env_config.effective_name.is_empty() {
                    worker_name_to_package.insert(env_config.effective_name.clone(), &pkg.name);
                }
            }
        }
    }

    debug!(
        worker_name_count = worker_name_to_package.len(),
        "Built worker name to package map for forwards compat"
    );

    // Precompute a name -> ClassDefinition lookup per package so inherited
    // methods can be resolved via collect_effective_method_names.
    let base_class_maps: FxHashMap<&str, FxHashMap<&str, &ClassDefinition>> =
        base_classes_by_package
            .iter()
            .map(|(pkg, classes)| {
                (
                    pkg.as_str(),
                    classes.iter().map(|c| (c.name.as_str(), c)).collect(),
                )
            })
            .collect();

    // Track which impacts we've already reported to avoid duplicates
    let mut seen_impacts: std::collections::HashSet<(
        String,
        String,
        String,
        String,
        Option<String>,
    )> = std::collections::HashSet::new();

    // For each caller package with detected call sites
    for (caller_package, caller_detection) in caller_results {
        let _span =
            tracing::debug_span!("forwards_compat_caller", package = %caller_package).entered();

        // Get caller's wrangler config from HEAD workspace
        let Some(caller_pkg) = head_workspace.packages.get(caller_package) else {
            continue;
        };
        let Some(caller_config) = &caller_pkg.wrangler_config else {
            continue;
        };

        // Get environment config(s) to check
        let env_configs_to_check: Vec<(Option<&str>, &crate::wrangler::EnvironmentConfig)> =
            match env {
                Some(env_name) => {
                    vec![(Some(env_name), caller_config.get_env_config(Some(env_name)))]
                }
                None => {
                    let mut configs: Vec<(Option<&str>, &crate::wrangler::EnvironmentConfig)> =
                        vec![(None, &caller_config.default_env)];
                    for (env_name, env_config) in &caller_config.environments {
                        configs.push((Some(env_name.as_str()), env_config));
                    }
                    configs
                }
            };

        for (env_name, env_config) in env_configs_to_check {
            // Build a map of binding_name -> (callee_package, target_class_name)
            // For service bindings, target_class_name is None (we need to determine it)
            // For DO bindings, target_class_name is the class_name from the binding
            let mut binding_targets: FxHashMap<&str, (String, Option<&str>)> = FxHashMap::default();

            // Map service bindings
            for service_binding in &env_config.services {
                if let Some(callee_pkg_name) = resolve_service_target(
                    &service_binding.service,
                    &worker_name_to_package,
                    head_workspace,
                ) {
                    binding_targets.insert(&service_binding.binding, (callee_pkg_name, None));
                }
            }

            // Map DO bindings with external script_name
            if let Some(do_config) = &env_config.durable_objects {
                for do_binding in &do_config.bindings {
                    if let Some(script_name) = &do_binding.script_name {
                        if let Some(callee_pkg_name) = resolve_service_target(
                            script_name,
                            &worker_name_to_package,
                            head_workspace,
                        ) {
                            binding_targets.insert(
                                &do_binding.name,
                                (callee_pkg_name, Some(do_binding.class_name.as_str())),
                            );
                        }
                    }
                }
            }

            // For each call site, check if the method exists in base
            for call_site in &caller_detection.call_sites {
                let Some((callee_package, target_class)) =
                    binding_targets.get(call_site.binding_name.as_str())
                else {
                    trace!(
                        binding = %call_site.binding_name,
                        "Skipping call site - binding not mapped to package"
                    );
                    continue;
                };

                // Edge case 1: If callee package doesn't exist in base, skip
                // (new package, no "old implementation" to worry about)
                if !base_workspace.packages.contains_key(callee_package) {
                    trace!(
                        callee = %callee_package,
                        "Skipping - callee package doesn't exist in base (new package)"
                    );
                    continue;
                }

                // Get base classes for the callee package
                let Some(base_classes) = base_classes_by_package.get(callee_package) else {
                    trace!(
                        callee = %callee_package,
                        "Skipping - no base classes found for callee package"
                    );
                    continue;
                };

                // Determine which class to check against
                let target_class_def = match target_class {
                    // DO binding: specific class
                    Some(class_name) => base_classes.iter().find(|c| c.name == *class_name),
                    // Service binding: need to determine target class
                    None => {
                        // Edge case 2: If multiple classes, skip (can't determine target)
                        if base_classes.len() > 1 {
                            trace!(
                                callee = %callee_package,
                                class_count = base_classes.len(),
                                "Skipping service binding - multiple classes in callee (ambiguous)"
                            );
                            continue;
                        }
                        base_classes.first()
                    }
                };

                let Some(target_class_def) = target_class_def else {
                    trace!(
                        callee = %callee_package,
                        target_class = ?target_class,
                        "Skipping - target class not found in base"
                    );
                    continue;
                };

                let method_exists = match base_class_maps.get(callee_package.as_str()) {
                    Some(by_name) => collect_effective_method_names(target_class_def, by_name)
                        .contains(call_site.callee_method.as_str()),
                    None => target_class_def
                        .methods
                        .iter()
                        .any(|m| m.name == call_site.callee_method),
                };

                if !method_exists {
                    // Found a forwards compat issue!
                    let impact_key = (
                        caller_package.clone(),
                        callee_package.clone(),
                        call_site.binding_name.clone(),
                        call_site.callee_method.clone(),
                        env_name.map(String::from),
                    );

                    if seen_impacts.contains(&impact_key) {
                        continue;
                    }
                    seen_impacts.insert(impact_key);

                    debug!(
                        caller = %caller_package,
                        callee = %callee_package,
                        binding = %call_site.binding_name,
                        method = %call_site.callee_method,
                        class = %target_class_def.name,
                        "Detected forwards compat issue: method not in base"
                    );

                    // Collect all call sites for this method
                    let affected_call_sites: Vec<RpcCallSite> = caller_detection
                        .call_sites
                        .iter()
                        .filter(|site| {
                            site.binding_name == call_site.binding_name
                                && site.callee_method == call_site.callee_method
                        })
                        .cloned()
                        .collect();

                    impacts.push(ForwardsCompatImpact {
                        caller_package: caller_package.clone(),
                        callee_package: callee_package.clone(),
                        binding_name: call_site.binding_name.clone(),
                        breaking_change: ForwardsBreakingChange::MethodNotInBase {
                            method_name: call_site.callee_method.clone(),
                            class_name: target_class_def.name.clone(),
                        },
                        affected_call_sites,
                        environment: env_name.map(String::from),
                    });
                }
            }
        }
    }

    impacts
}

/// Analyze forwards compatibility by directly comparing class definitions.
///
/// Unlike `analyze_forwards_compat_impacts`, this function does NOT require call site
/// analysis. It simply compares HEAD classes against BASE classes and reports all
/// methods that exist in HEAD but not in BASE.
///
/// This is useful when you want to be notified of any new DO/Entrypoint methods,
/// regardless of whether they're being called yet.
///
/// # Arguments
/// * `base_classes` - Classes extracted from base version
/// * `head_classes` - Classes extracted from head version
/// * `package_name` - Name of the package (used for reporting)
///
/// # Returns
/// List of forwards compatibility impacts (with empty `affected_call_sites`)
pub fn analyze_forwards_compat_without_callsites(
    base_classes: &[ClassDefinition],
    head_classes: &[ClassDefinition],
    package_name: &str,
) -> Vec<ForwardsCompatImpact> {
    let mut impacts = Vec::new();

    // Build a map of base class name -> class definition
    let base_class_map: FxHashMap<&str, &ClassDefinition> =
        base_classes.iter().map(|c| (c.name.as_str(), c)).collect();

    // For each class in HEAD
    for head_class in head_classes {
        // Find the corresponding class in BASE
        let Some(base_class) = base_class_map.get(head_class.name.as_str()) else {
            // New class in HEAD - all methods are "new"
            // Report each method as a forwards compat issue
            for method in &head_class.methods {
                debug!(
                    package = %package_name,
                    class = %head_class.name,
                    method = %method.name,
                    "Detected new method (new class in HEAD)"
                );

                impacts.push(ForwardsCompatImpact {
                    caller_package: package_name.to_string(),
                    callee_package: package_name.to_string(),
                    binding_name: head_class.name.clone(),
                    breaking_change: ForwardsBreakingChange::MethodNotInBase {
                        method_name: method.name.clone(),
                        class_name: head_class.name.clone(),
                    },
                    affected_call_sites: Vec::new(),
                    environment: None,
                });
            }
            continue;
        };

        // Build a set of method names in the base class, including methods
        // inherited from its superclass chain (see collect_effective_method_names).
        let base_method_names = collect_effective_method_names(base_class, &base_class_map);

        // Check each method in HEAD
        for method in &head_class.methods {
            if !base_method_names.contains(method.name.as_str()) {
                // Method exists in HEAD but not in BASE
                debug!(
                    package = %package_name,
                    class = %head_class.name,
                    method = %method.name,
                    "Detected new method in existing class"
                );

                impacts.push(ForwardsCompatImpact {
                    caller_package: package_name.to_string(),
                    callee_package: package_name.to_string(),
                    binding_name: head_class.name.clone(),
                    breaking_change: ForwardsBreakingChange::MethodNotInBase {
                        method_name: method.name.clone(),
                        class_name: head_class.name.clone(),
                    },
                    affected_call_sites: Vec::new(),
                    environment: None,
                });
            }
        }
    }

    impacts
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{ClassKind, MethodSignature, StubSource};
    use crate::workspace::{WorkspaceManager, WorkspacePackage};
    use crate::wrangler::{
        DurableObjectBinding, DurableObjectsConfig, EnvironmentConfig, WranglerConfig,
    };
    use std::collections::HashMap;
    use std::path::PathBuf;

    #[test]
    fn test_type_origin_tracker() {
        let mut tracker = TypeOriginTracker::new();
        tracker.register("UserData", "@myorg/shared", "src/types.ts");

        assert!(tracker.is_from_package("UserData", "@myorg/shared"));
        assert!(!tracker.is_from_package("UserData", "@myorg/api"));
        assert!(!tracker.is_from_package("Unknown", "@myorg/shared"));

        let origin = tracker.get_origin("UserData").unwrap();
        assert_eq!(origin.package_name, "@myorg/shared");
        assert_eq!(origin.file_path, "src/types.ts");
    }

    #[test]
    fn test_attribute_breaking_change() {
        let change = BreakingChange::MethodRemoved {
            class_name: "ApiWorker".to_string(),
            method_name: "getUser".to_string(),
            file_path: "src/index.ts".to_string(),
            package_name: None,
            location: None,
        };

        let tracker = TypeOriginTracker::new();
        let attributed = attribute_breaking_change(change, "@myorg/api", &tracker);

        assert_eq!(attributed.package_name(), Some("@myorg/api"));
    }

    // Helper to create a simple class definition
    fn make_class(name: &str, methods: &[&str]) -> ClassDefinition {
        ClassDefinition {
            name: name.to_string(),
            file_path: "src/index.ts".to_string(),
            extends: ClassKind::WorkerEntrypoint,
            extends_name: "WorkerEntrypoint".to_string(),
            methods: methods
                .iter()
                .map(|m| MethodSignature {
                    name: m.to_string(),
                    is_static: false,
                    is_async: true,
                    type_parameters: vec![],
                    overloads: vec![],
                    implementation: None,
                    span: None,
                })
                .collect(),
            span: None,
        }
    }

    // Helper to create a class definition that extends a named parent class.
    fn make_subclass(name: &str, parent: &str, methods: &[&str]) -> ClassDefinition {
        ClassDefinition {
            extends_name: parent.to_string(),
            ..make_class(name, methods)
        }
    }

    // Helper to create a call site
    fn make_call_site(binding: &str, method: &str, func: &str) -> RpcCallSite {
        RpcCallSite {
            file_path: "src/index.ts".to_string(),
            caller_function: func.to_string(),
            line: 10,
            column: 5,
            binding_name: binding.to_string(),
            callee_method: method.to_string(),
            stub_source: StubSource::DirectEnvAccess,
        }
    }

    // Helper to create a workspace with packages
    fn make_workspace(packages: Vec<(&str, Option<&[(&str, &str)]>)>) -> WorkspaceInfo {
        let mut pkg_map = HashMap::new();
        for (pkg_name, bindings) in packages {
            let wrangler_config = if let Some(bindings) = bindings {
                let services: Vec<ServiceBinding> = bindings
                    .iter()
                    .map(|(binding, service)| ServiceBinding {
                        binding: binding.to_string(),
                        service: service.to_string(),
                        entrypoint: None,
                    })
                    .collect();
                Some(WranglerConfig {
                    name: Some(pkg_name.to_string()),
                    main: PathBuf::from("src/index.ts"),
                    default_env: EnvironmentConfig {
                        effective_name: pkg_name.to_string(),
                        services,
                        durable_objects: None,
                    },
                    environments: HashMap::new(),
                })
            } else {
                Some(WranglerConfig {
                    name: Some(pkg_name.to_string()),
                    main: PathBuf::from("src/index.ts"),
                    default_env: EnvironmentConfig {
                        effective_name: pkg_name.to_string(),
                        services: vec![],
                        durable_objects: None,
                    },
                    environments: HashMap::new(),
                })
            };

            pkg_map.insert(
                pkg_name.to_string(),
                WorkspacePackage {
                    name: pkg_name.to_string(),
                    path: PathBuf::from(format!("packages/{}", pkg_name)),
                    entry_point: Some(PathBuf::from("src/index.ts")),
                    dependencies: HashMap::new(),
                    is_worker: true,
                    wrangler_config,
                },
            );
        }

        WorkspaceInfo {
            root: PathBuf::from("/test"),
            manager: WorkspaceManager::Npm,
            packages: pkg_map,
        }
    }

    #[test]
    fn test_forwards_compat_new_method() {
        // BASE: Service with methods [foo, bar]
        // HEAD caller: Calls [foo, bar, newMethod]
        // Expected: Detect newMethod as forwards compat issue

        let base_workspace = make_workspace(vec![
            ("api-gateway", Some(&[("USER_SERVICE", "user-service")])),
            ("user-service", None),
        ]);

        let head_workspace = make_workspace(vec![
            ("api-gateway", Some(&[("USER_SERVICE", "user-service")])),
            ("user-service", None),
        ]);

        let mut base_classes: FxHashMap<String, Vec<ClassDefinition>> = FxHashMap::default();
        base_classes.insert(
            "user-service".to_string(),
            vec![make_class("UserWorker", &["foo", "bar"])],
        );

        let mut caller_results: FxHashMap<String, CallerDetectionResult> = FxHashMap::default();
        caller_results.insert(
            "api-gateway".to_string(),
            CallerDetectionResult {
                call_sites: vec![
                    make_call_site("USER_SERVICE", "foo", "handleFoo"),
                    make_call_site("USER_SERVICE", "newMethod", "handleNew"),
                ],
            },
        );

        let impacts = analyze_forwards_compat_impacts(
            &base_workspace,
            &head_workspace,
            &base_classes,
            &caller_results,
            None,
        );

        assert_eq!(impacts.len(), 1);
        assert_eq!(impacts[0].caller_package, "api-gateway");
        assert_eq!(impacts[0].callee_package, "user-service");
        assert_eq!(impacts[0].binding_name, "USER_SERVICE");
        match &impacts[0].breaking_change {
            ForwardsBreakingChange::MethodNotInBase {
                method_name,
                class_name,
            } => {
                assert_eq!(method_name, "newMethod");
                assert_eq!(class_name, "UserWorker");
            }
        }
    }

    #[test]
    fn test_forwards_compat_skip_new_package() {
        // BASE: user-service doesn't exist
        // HEAD: user-service exists, api-gateway calls it
        // Expected: No impact (callee is new, no old impl to worry about)

        let base_workspace = make_workspace(vec![
            ("api-gateway", Some(&[("USER_SERVICE", "user-service")])),
            // Note: user-service NOT in base
        ]);

        let head_workspace = make_workspace(vec![
            ("api-gateway", Some(&[("USER_SERVICE", "user-service")])),
            ("user-service", None),
        ]);

        // No base classes for user-service (it's new)
        let base_classes: FxHashMap<String, Vec<ClassDefinition>> = FxHashMap::default();

        let mut caller_results: FxHashMap<String, CallerDetectionResult> = FxHashMap::default();
        caller_results.insert(
            "api-gateway".to_string(),
            CallerDetectionResult {
                call_sites: vec![make_call_site("USER_SERVICE", "newMethod", "handleNew")],
            },
        );

        let impacts = analyze_forwards_compat_impacts(
            &base_workspace,
            &head_workspace,
            &base_classes,
            &caller_results,
            None,
        );

        // Should be empty - callee package doesn't exist in base
        assert!(impacts.is_empty());
    }

    #[test]
    fn test_forwards_compat_skip_multiple_classes() {
        // BASE: Package with multiple classes
        // HEAD caller: Calls via service binding (no class_name)
        // Expected: Skip (can't determine target class)

        let base_workspace = make_workspace(vec![
            ("api-gateway", Some(&[("USER_SERVICE", "user-service")])),
            ("user-service", None),
        ]);

        let head_workspace = make_workspace(vec![
            ("api-gateway", Some(&[("USER_SERVICE", "user-service")])),
            ("user-service", None),
        ]);

        let mut base_classes: FxHashMap<String, Vec<ClassDefinition>> = FxHashMap::default();
        // Multiple classes in user-service
        base_classes.insert(
            "user-service".to_string(),
            vec![
                make_class("UserWorker", &["foo"]),
                make_class("AdminWorker", &["admin"]),
            ],
        );

        let mut caller_results: FxHashMap<String, CallerDetectionResult> = FxHashMap::default();
        caller_results.insert(
            "api-gateway".to_string(),
            CallerDetectionResult {
                call_sites: vec![make_call_site("USER_SERVICE", "newMethod", "handleNew")],
            },
        );

        let impacts = analyze_forwards_compat_impacts(
            &base_workspace,
            &head_workspace,
            &base_classes,
            &caller_results,
            None,
        );

        // Should be empty - can't determine which class the service binding targets
        assert!(impacts.is_empty());
    }

    #[test]
    fn test_forwards_compat_do_binding_with_class() {
        // BASE: Package with multiple classes including UserDO
        // HEAD caller: Calls via DO binding with class_name: "UserDO"
        // Expected: Check against UserDO specifically

        let mut head_pkg_map = HashMap::new();
        head_pkg_map.insert(
            "api-gateway".to_string(),
            WorkspacePackage {
                name: "api-gateway".to_string(),
                path: PathBuf::from("packages/api-gateway"),
                entry_point: Some(PathBuf::from("src/index.ts")),
                dependencies: HashMap::new(),
                is_worker: true,
                wrangler_config: Some(WranglerConfig {
                    name: Some("api-gateway".to_string()),
                    main: PathBuf::from("src/index.ts"),
                    default_env: EnvironmentConfig {
                        effective_name: "api-gateway".to_string(),
                        services: vec![],
                        durable_objects: Some(DurableObjectsConfig {
                            bindings: vec![DurableObjectBinding {
                                name: "USER_DO".to_string(),
                                class_name: "UserDO".to_string(),
                                script_name: Some("user-service".to_string()),
                            }],
                        }),
                    },
                    environments: HashMap::new(),
                }),
            },
        );
        head_pkg_map.insert(
            "user-service".to_string(),
            WorkspacePackage {
                name: "user-service".to_string(),
                path: PathBuf::from("packages/user-service"),
                entry_point: Some(PathBuf::from("src/index.ts")),
                dependencies: HashMap::new(),
                is_worker: true,
                wrangler_config: Some(WranglerConfig {
                    name: Some("user-service".to_string()),
                    main: PathBuf::from("src/index.ts"),
                    default_env: EnvironmentConfig {
                        effective_name: "user-service".to_string(),
                        services: vec![],
                        durable_objects: None,
                    },
                    environments: HashMap::new(),
                }),
            },
        );

        let head_workspace = WorkspaceInfo {
            root: PathBuf::from("/test"),
            manager: WorkspaceManager::Npm,
            packages: head_pkg_map,
        };

        // Base workspace same structure
        let base_workspace = head_workspace.clone();

        let mut base_classes: FxHashMap<String, Vec<ClassDefinition>> = FxHashMap::default();
        // Multiple classes in user-service, but DO binding targets UserDO
        base_classes.insert(
            "user-service".to_string(),
            vec![
                make_class("UserDO", &["getData"]),
                make_class("AdminDO", &["admin"]),
            ],
        );

        let mut caller_results: FxHashMap<String, CallerDetectionResult> = FxHashMap::default();
        caller_results.insert(
            "api-gateway".to_string(),
            CallerDetectionResult {
                call_sites: vec![make_call_site("USER_DO", "newMethod", "handleNew")],
            },
        );

        let impacts = analyze_forwards_compat_impacts(
            &base_workspace,
            &head_workspace,
            &base_classes,
            &caller_results,
            None,
        );

        // Should detect the issue - we know the DO binding targets UserDO
        assert_eq!(impacts.len(), 1);
        match &impacts[0].breaking_change {
            ForwardsBreakingChange::MethodNotInBase {
                method_name,
                class_name,
            } => {
                assert_eq!(method_name, "newMethod");
                assert_eq!(class_name, "UserDO");
            }
        }
    }

    #[test]
    fn test_forwards_compat_existing_method_no_impact() {
        // BASE: Service with methods [foo, bar]
        // HEAD caller: Calls [foo]
        // Expected: No impact (method exists in base)

        let base_workspace = make_workspace(vec![
            ("api-gateway", Some(&[("USER_SERVICE", "user-service")])),
            ("user-service", None),
        ]);

        let head_workspace = make_workspace(vec![
            ("api-gateway", Some(&[("USER_SERVICE", "user-service")])),
            ("user-service", None),
        ]);

        let mut base_classes: FxHashMap<String, Vec<ClassDefinition>> = FxHashMap::default();
        base_classes.insert(
            "user-service".to_string(),
            vec![make_class("UserWorker", &["foo", "bar"])],
        );

        let mut caller_results: FxHashMap<String, CallerDetectionResult> = FxHashMap::default();
        caller_results.insert(
            "api-gateway".to_string(),
            CallerDetectionResult {
                call_sites: vec![make_call_site("USER_SERVICE", "foo", "handleFoo")],
            },
        );

        let impacts = analyze_forwards_compat_impacts(
            &base_workspace,
            &head_workspace,
            &base_classes,
            &caller_results,
            None,
        );

        // Should be empty - foo exists in base
        assert!(impacts.is_empty());
    }

    #[test]
    fn test_forwards_compat_without_callsites_new_method() {
        // BASE: Service with methods [foo]
        // HEAD: Service with methods [foo, bar]
        // Expected: bar is reported as new (without call site analysis)

        let base_classes = vec![make_class("UserWorker", &["foo"])];
        let head_classes = vec![make_class("UserWorker", &["foo", "bar"])];

        let impacts =
            analyze_forwards_compat_without_callsites(&base_classes, &head_classes, "user-service");

        assert_eq!(impacts.len(), 1);
        assert_eq!(impacts[0].binding_name, "UserWorker");
        match &impacts[0].breaking_change {
            ForwardsBreakingChange::MethodNotInBase {
                method_name,
                class_name,
            } => {
                assert_eq!(method_name, "bar");
                assert_eq!(class_name, "UserWorker");
            }
        }
        // No call sites should be populated
        assert!(impacts[0].affected_call_sites.is_empty());
    }

    #[test]
    fn test_forwards_compat_without_callsites_no_new_methods() {
        // BASE: Service with methods [foo, bar]
        // HEAD: Service with methods [foo, bar]
        // Expected: No impacts

        let base_classes = vec![make_class("UserWorker", &["foo", "bar"])];
        let head_classes = vec![make_class("UserWorker", &["foo", "bar"])];

        let impacts =
            analyze_forwards_compat_without_callsites(&base_classes, &head_classes, "user-service");

        assert!(impacts.is_empty());
    }

    #[test]
    fn test_forwards_compat_without_callsites_new_class() {
        // BASE: No classes
        // HEAD: Service with methods [foo, bar]
        // Expected: Both methods reported as new (entire class is new)

        let base_classes = vec![];
        let head_classes = vec![make_class("UserWorker", &["foo", "bar"])];

        let impacts =
            analyze_forwards_compat_without_callsites(&base_classes, &head_classes, "user-service");

        assert_eq!(impacts.len(), 2);

        let method_names: Vec<&str> = impacts
            .iter()
            .map(|i| match &i.breaking_change {
                ForwardsBreakingChange::MethodNotInBase { method_name, .. } => method_name.as_str(),
            })
            .collect();

        assert!(method_names.contains(&"foo"));
        assert!(method_names.contains(&"bar"));
    }

    #[test]
    fn test_forwards_compat_without_callsites_multiple_classes() {
        // BASE: ClassA with [foo], ClassB with [bar]
        // HEAD: ClassA with [foo, newA], ClassB with [bar, newB]
        // Expected: newA and newB reported

        let base_classes = vec![
            make_class("ClassA", &["foo"]),
            make_class("ClassB", &["bar"]),
        ];
        let head_classes = vec![
            make_class("ClassA", &["foo", "newA"]),
            make_class("ClassB", &["bar", "newB"]),
        ];

        let impacts =
            analyze_forwards_compat_without_callsites(&base_classes, &head_classes, "my-package");

        assert_eq!(impacts.len(), 2);

        let method_names: Vec<&str> = impacts
            .iter()
            .map(|i| match &i.breaking_change {
                ForwardsBreakingChange::MethodNotInBase { method_name, .. } => method_name.as_str(),
            })
            .collect();

        assert!(method_names.contains(&"newA"));
        assert!(method_names.contains(&"newB"));
    }

    #[test]
    fn test_collect_effective_method_names_includes_inherited() {
        // Child (empty) -> Mid [midMethod] -> Base [baseMethod]
        let base = make_class("Base", &["baseMethod"]);
        let mid = make_subclass("Mid", "Base", &["midMethod"]);
        let child = make_subclass("Child", "Mid", &[]);

        let classes = [&base, &mid, &child];
        let by_name: FxHashMap<&str, &ClassDefinition> =
            classes.iter().map(|c| (c.name.as_str(), *c)).collect();

        let names = collect_effective_method_names(&child, &by_name);

        assert!(names.contains("midMethod"));
        assert!(names.contains("baseMethod"));
        assert_eq!(names.len(), 2);
    }

    #[test]
    fn test_collect_effective_method_names_cycle_guard() {
        // Pathological A <-> B cycle should terminate and still collect both.
        let a = make_subclass("A", "B", &["aMethod"]);
        let b = make_subclass("B", "A", &["bMethod"]);

        let classes = [&a, &b];
        let by_name: FxHashMap<&str, &ClassDefinition> =
            classes.iter().map(|c| (c.name.as_str(), *c)).collect();

        let names = collect_effective_method_names(&a, &by_name);

        assert!(names.contains("aMethod"));
        assert!(names.contains("bMethod"));
    }

    #[test]
    fn test_forwards_compat_inherited_method_no_false_positive() {
        // `class ChatRoom extends BaseRoom {}` inherits getData() from a same-package parent:
        // a call to it must NOT be flagged, but a genuinely missing method must be.

        let mut head_pkg_map = HashMap::new();
        head_pkg_map.insert(
            "api-gateway".to_string(),
            WorkspacePackage {
                name: "api-gateway".to_string(),
                path: PathBuf::from("packages/api-gateway"),
                entry_point: Some(PathBuf::from("src/index.ts")),
                dependencies: HashMap::new(),
                is_worker: true,
                wrangler_config: Some(WranglerConfig {
                    name: Some("api-gateway".to_string()),
                    main: PathBuf::from("src/index.ts"),
                    default_env: EnvironmentConfig {
                        effective_name: "api-gateway".to_string(),
                        services: vec![],
                        durable_objects: Some(DurableObjectsConfig {
                            bindings: vec![DurableObjectBinding {
                                name: "CHAT_ROOMS".to_string(),
                                class_name: "ChatRoom".to_string(),
                                script_name: Some("rooms".to_string()),
                            }],
                        }),
                    },
                    environments: HashMap::new(),
                }),
            },
        );
        head_pkg_map.insert(
            "rooms".to_string(),
            WorkspacePackage {
                name: "rooms".to_string(),
                path: PathBuf::from("packages/rooms"),
                entry_point: Some(PathBuf::from("src/index.ts")),
                dependencies: HashMap::new(),
                is_worker: true,
                wrangler_config: Some(WranglerConfig {
                    name: Some("rooms".to_string()),
                    main: PathBuf::from("src/index.ts"),
                    default_env: EnvironmentConfig {
                        effective_name: "rooms".to_string(),
                        services: vec![],
                        durable_objects: None,
                    },
                    environments: HashMap::new(),
                }),
            },
        );

        let head_workspace = WorkspaceInfo {
            root: PathBuf::from("/test"),
            manager: WorkspaceManager::Npm,
            packages: head_pkg_map,
        };
        let base_workspace = head_workspace.clone();

        let mut base_classes: FxHashMap<String, Vec<ClassDefinition>> = FxHashMap::default();
        base_classes.insert(
            "rooms".to_string(),
            vec![
                make_class("BaseRoom", &["getData"]),
                make_subclass("ChatRoom", "BaseRoom", &[]),
            ],
        );

        let mut caller_results: FxHashMap<String, CallerDetectionResult> = FxHashMap::default();
        caller_results.insert(
            "api-gateway".to_string(),
            CallerDetectionResult {
                call_sites: vec![
                    make_call_site("CHAT_ROOMS", "getData", "handleMessage"),
                    make_call_site("CHAT_ROOMS", "trulyMissing", "handleMessage"),
                ],
            },
        );

        let impacts = analyze_forwards_compat_impacts(
            &base_workspace,
            &head_workspace,
            &base_classes,
            &caller_results,
            None,
        );

        // Only the genuinely missing method should be reported; the inherited
        // getData() must not produce a false positive.
        assert_eq!(impacts.len(), 1);
        match &impacts[0].breaking_change {
            ForwardsBreakingChange::MethodNotInBase {
                method_name,
                class_name,
            } => {
                assert_eq!(method_name, "trulyMissing");
                assert_eq!(class_name, "ChatRoom");
            }
        }
    }

    #[test]
    fn test_forwards_compat_without_callsites_inherited_method_no_impact() {
        // An empty subclass in HEAD that inherits its parent's methods (also
        // present via the same parent in BASE) must not be reported as "new".
        let base_classes = vec![
            make_class("BaseRoom", &["getData"]),
            make_subclass("ChatRoom", "BaseRoom", &[]),
        ];
        let head_classes = vec![
            make_class("BaseRoom", &["getData"]),
            make_subclass("ChatRoom", "BaseRoom", &[]),
        ];

        let impacts =
            analyze_forwards_compat_without_callsites(&base_classes, &head_classes, "rooms");

        assert!(impacts.is_empty());
    }
}
