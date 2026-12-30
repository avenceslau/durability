//! Cross-package type usage tracking and service binding impact analysis.
//!
//! This module handles:
//! - Tracking which packages define types used in JSRPC signatures
//! - Analyzing service bindings to detect cross-worker breaking changes
//! - Correlating breaking changes with call sites in callers
//! - Generating service binding impact reports

use crate::assignability::{is_assignable, is_builtin, is_utility_type};
use crate::caller_detector::{exported_binding, is_exported_binding, RpcTargets};
use crate::differ::class_index;
use rustc_hash::{FxHashMap, FxHashSet};
use std::path::PathBuf;

use crate::types::{
    BreakingChange, CallerDetectionResult, CallerRevision, ClassDefinition, ForwardsBreakingChange,
    ForwardsCompatImpact, MethodSignature, PackageResult, Parameter, PassedArgument, ResolvedType,
    ResultUse, RpcCallSite, ServiceBindingImpact, WorkspaceCoverage,
};
use crate::workspace::{WorkspaceInfo, WorkspacePackage};
use crate::wrangler::{RpcBinding, ServiceBinding};
use std::collections::{BTreeMap, BTreeSet};

pub fn analyze_service_binding_impacts(
    workspace: &WorkspaceInfo,
    package_results: &[PackageResult],
    env: Option<&str>,
) -> crate::Result<Vec<ServiceBindingImpact>> {
    analyze_service_and_durable_object_binding_impacts_with_callers(
        workspace,
        package_results,
        &FxHashMap::default(),
        &FxHashMap::default(),
        env,
    )
}

pub use analyze_service_and_durable_object_binding_impacts_with_callers as analyze_service_binding_impacts_with_callers;

pub fn analyze_service_and_durable_object_binding_impacts_with_callers(
    workspace: &WorkspaceInfo,
    package_results: &[PackageResult],
    caller_results: &FxHashMap<String, CallerDetectionResult>,
    base_classes: &FxHashMap<String, Vec<ClassDefinition>>,
    env: Option<&str>,
) -> crate::Result<Vec<ServiceBindingImpact>> {
    let mut coverage = WorkspaceCoverage::new(false, false);
    let impacts = analyze_service_binding_impacts_with_coverage(
        workspace,
        package_results,
        caller_results,
        base_classes,
        env,
        &mut coverage,
    )?;
    coverage.ensure_complete()?;
    Ok(impacts)
}

pub fn analyze_service_binding_impacts_with_coverage(
    workspace: &WorkspaceInfo,
    package_results: &[PackageResult],
    caller_results: &FxHashMap<String, CallerDetectionResult>,
    base_classes: &FxHashMap<String, Vec<ClassDefinition>>,
    env: Option<&str>,
    coverage: &mut WorkspaceCoverage,
) -> crate::Result<Vec<ServiceBindingImpact>> {
    let mut impacts = Vec::new();

    let results: FxHashMap<_, _> = package_results
        .iter()
        .map(|result| (result.package_name.as_str(), result))
        .collect();
    let names = worker_names(workspace, env)?;

    for caller in workspace.worker_packages() {
        let Some(config) = &caller.wrangler_config else {
            continue;
        };
        let calls = caller_results.get(&caller.name);
        for (env_name, environment) in config.selected_environments(env) {
            let mut seen = FxHashSet::default();
            let targets = Targets::new(environment, base_classes.get(&caller.name));
            for binding in targets.iter() {
                let package = match binding.script {
                    None => Some(caller.name.as_str()),
                    Some(script) => names.get(script).copied(),
                };
                let Some(callee) = package.and_then(|name| results.get(name)) else {
                    continue;
                };
                let classes = base_classes.get(&callee.package_name);
                let target = binding.class_name.or_else(|| {
                    default_entrypoint(workspace, &callee.package_name, classes?)
                        .map(|class| class.name.as_str())
                });
                let by_name = class_index(classes.into_iter().flatten());
                for change in &callee.breaking_changes {
                    if target.is_some_and(|name| !affects_class(name, change, &by_name)) {
                        continue;
                    }
                    if let (None, Some(classes)) = (target, classes) {
                        if !classes.iter().any(|class| {
                            class.extends == crate::types::ClassKind::WorkerEntrypoint
                                && class.name == change.class_name()
                        }) {
                            continue;
                        }
                        return Err(crate::TenetError::UnresolvedBinding {
                            caller: caller.name.clone(),
                            binding: binding.name.to_owned(),
                            target: callee.package_name.clone(),
                        });
                    }
                    if !seen.insert((binding.name, &callee.package_name, change)) {
                        continue;
                    }
                    impacts.push(ServiceBindingImpact {
                        caller_package: caller.name.clone(),
                        callee_package: callee.package_name.clone(),
                        binding_name: binding.name.to_owned(),
                        breaking_change: change.clone(),
                        affected_call_sites: find_affected_call_sites(calls, binding.name, change),
                        environment: env_name.map(String::from),
                    });
                }
            }
        }
    }

    for impact in &impacts {
        let Some(calls) = caller_results.get(&impact.caller_package) else {
            continue;
        };
        let unresolved = &calls.unresolved_receiver_locations_by_method;
        if unresolved.is_empty() {
            continue;
        }

        let change = &impact.breaking_change;
        let mut record = |method: &str| {
            if let Some(locations) = unresolved.get(method) {
                coverage.record_unresolved(
                    CallerRevision::Base,
                    &impact.caller_package,
                    method,
                    locations,
                );
            }
        };
        if let Some(method) = change.method_name() {
            record(method);
            continue;
        }

        let Some(classes) = base_classes.get(&impact.callee_package) else {
            continue;
        };
        let Some(class) = classes
            .iter()
            .find(|class| class.name == change.class_name())
        else {
            continue;
        };
        for method in rpc_methods(class, classes).into_keys() {
            record(method);
        }
    }
    // Every Durable Object is in `exports`, so only a call shows that the Worker uses it there.
    impacts.retain(|impact| {
        !is_exported_binding(&impact.binding_name) || !impact.affected_call_sites.is_empty()
    });

    Ok(impacts)
}

fn worker_names<'a>(
    workspace: &'a WorkspaceInfo,
    env: Option<&str>,
) -> crate::Result<FxHashMap<String, &'a str>> {
    let mut names = FxHashMap::default();
    let mut workers = workspace.worker_packages();
    workers.sort_by_key(|pkg| &pkg.name);
    for package in workers {
        let Some(config) = &package.wrangler_config else {
            continue;
        };
        for (_, environment) in config.selected_environments(env) {
            let name = &environment.effective_name;
            if name.is_empty() {
                continue;
            }
            let Some(other) = names.insert(name.clone(), package.name.as_str()) else {
                continue;
            };
            if other != package.name {
                return Err(crate::TenetError::DuplicateWorker {
                    name: name.clone(),
                    first: other.to_string(),
                    second: package.name.clone(),
                });
            }
        }
    }
    Ok(names)
}

fn affects_class(
    target: &str,
    change: &BreakingChange,
    classes: &FxHashMap<&str, &ClassDefinition>,
) -> bool {
    let mut name = target;
    let mut seen = FxHashSet::default();
    while name != change.class_name() {
        let Some(class) = classes.get(name) else {
            return false;
        };
        if !seen.insert(name) {
            return false;
        }
        // A nearer override shields the bound class from changes to the ancestor's method.
        if class
            .methods
            .iter()
            .any(|method| Some(method.name.as_str()) == change.method_name())
        {
            return false;
        }
        name = &class.extends_name;
    }
    true
}

fn find_affected_call_sites(
    caller_detection: Option<&CallerDetectionResult>,
    binding_name: &str,
    change: &BreakingChange,
) -> Vec<RpcCallSite> {
    let Some(detection) = caller_detection else {
        return Vec::new();
    };

    let class_removed = matches!(change, BreakingChange::ClassRemoved { .. });
    let method = change.method_name();
    detection
        .call_sites
        .iter()
        .filter(|site| {
            site.binding_name == binding_name
                && (class_removed || method == Some(site.callee_method.as_str()))
        })
        .cloned()
        .collect()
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

fn binding_class<'a>(
    workspace: &WorkspaceInfo,
    package: &str,
    classes: &'a [ClassDefinition],
    name: Option<&str>,
) -> Option<&'a ClassDefinition> {
    let Some(name) = name else {
        return default_entrypoint(workspace, package, classes);
    };
    let mut matches = classes.iter().filter(|class| class.name == name);
    let first = matches.next()?;
    matches.next().is_none().then_some(first)
}

fn default_entrypoint<'a>(
    workspace: &WorkspaceInfo,
    package: &str,
    classes: &'a [ClassDefinition],
) -> Option<&'a ClassDefinition> {
    use crate::types::ClassKind;
    use oxc::ast::ast::{ExportDefaultDeclarationKind, Statement};

    let mut workers = classes
        .iter()
        .filter(|class| class.extends == ClassKind::WorkerEntrypoint);
    let first = workers.next()?;
    if workers.next().is_none() {
        return Some(first);
    }
    let (dir, path, source) = read_entry(workspace, package)?;
    let relative = path.strip_prefix(&dir).ok()?;
    let allocator = oxc::allocator::Allocator::default();
    let parsed = crate::parser::parse_typescript(&source, &path, &allocator).ok()?;
    let name = parsed.program.body.iter().find_map(|statement| {
        if let Statement::ExportNamedDeclaration(export) = statement {
            if export.source.is_some() || export.export_kind.is_type() {
                return None;
            }
            return export.specifiers.iter().find_map(|specifier| {
                (!specifier.export_kind.is_type() && specifier.exported.name() == "default")
                    .then(|| specifier.local.name().as_str())
            });
        }
        let Statement::ExportDefaultDeclaration(export) = statement else {
            return None;
        };
        match &export.declaration {
            ExportDefaultDeclarationKind::ClassDeclaration(class) => {
                Some(class.id.as_ref()?.name.as_str())
            }
            ExportDefaultDeclarationKind::Identifier(id) => Some(id.name.as_str()),
            _ => None,
        }
    })?;
    classes.iter().find(|class| {
        class.extends == ClassKind::WorkerEntrypoint
            && class.name == name
            && std::path::Path::new(&class.file_path).ends_with(relative)
    })
}

fn read_entry(workspace: &WorkspaceInfo, package: &str) -> Option<(PathBuf, PathBuf, String)> {
    let package = workspace.get_package(package)?;
    let dir = workspace.package_path(package).canonicalize().ok()?;
    let path = dir
        .join(&package.wrangler_config.as_ref()?.main)
        .canonicalize()
        .ok()?;
    let source = std::fs::read_to_string(&path).ok()?;
    Some((dir, path, source))
}

/// Whether the entry module exports `name`, or can't be read well enough to rule it out.
fn may_export(workspace: &WorkspaceInfo, package: &str, name: &str) -> bool {
    use oxc::ast::ast::{Declaration, Statement};

    let Some((_, path, source)) = read_entry(workspace, package) else {
        return true;
    };
    let allocator = oxc::allocator::Allocator::default();
    let Ok(parsed) = crate::parser::parse_typescript(&source, &path, &allocator) else {
        return true;
    };
    parsed.program.body.iter().any(|statement| match statement {
        Statement::ExportAllDeclaration(export) => export
            .exported
            .as_ref()
            .is_none_or(|exported| exported.name() == name),
        Statement::ExportNamedDeclaration(export) => {
            let declared = match &export.declaration {
                Some(Declaration::VariableDeclaration(variables)) => variables
                    .declarations
                    .iter()
                    .flat_map(|variable| variable.id.get_binding_identifiers())
                    .any(|id| id.name == name),
                Some(declaration) => declaration.id().is_some_and(|id| id.name == name),
                None => false,
            };
            declared
                || export
                    .specifiers
                    .iter()
                    .any(|specifier| specifier.exported.name() == name)
        }
        _ => false,
    })
}

/// A Worker's own new Durable Object class has no deployed objects to call, unless it may be a
/// renamed one. Objects keep running the old class until they restart.
fn is_new_local_object(
    class: &ClassDefinition,
    base_classes: &[ClassDefinition],
    head_classes: &[ClassDefinition],
) -> bool {
    use crate::types::ClassKind::DurableObject;

    class.extends == DurableObject
        && base_classes
            .iter()
            .filter(|old| old.extends == DurableObject)
            .all(|old| head_classes.iter().any(|new| new.name == old.name))
}

/// The bindings of one Worker, and the Durable Objects it can reach through `exports` without a
/// binding. A Durable Object can run another version than the code of its own Worker that calls it.
struct Targets<'a> {
    configured: Vec<RpcBinding<'a>>,
    exports: Vec<(String, &'a str)>,
}

impl<'a> Targets<'a> {
    fn new(
        environment: &'a crate::wrangler::EnvironmentConfig,
        classes: Option<&'a Vec<ClassDefinition>>,
    ) -> Self {
        Self {
            configured: environment.rpc_bindings().collect(),
            exports: classes
                .into_iter()
                .flatten()
                .filter(|class| class.extends == crate::types::ClassKind::DurableObject)
                .map(|class| (exported_binding(&class.name), class.name.as_str()))
                .collect(),
        }
    }

    fn iter(&self) -> impl Iterator<Item = RpcBinding<'_>> {
        let exports = self.exports.iter().map(|(name, class)| RpcBinding {
            name,
            script: None,
            class_name: Some(class),
        });
        self.configured.iter().copied().chain(exports)
    }
}

pub fn rpc_targets(
    workspace: &WorkspaceInfo,
    caller: &WorkspacePackage,
    env: Option<&str>,
    classes_by_package: &FxHashMap<String, Vec<ClassDefinition>>,
) -> crate::Result<RpcTargets> {
    let mut result = RpcTargets::default();
    let Some(config) = &caller.wrangler_config else {
        return Ok(result);
    };
    let packages = worker_names(workspace, env)?;
    let mut names_by_class: BTreeMap<(&str, &str), BTreeSet<String>> = BTreeMap::new();
    for (_, environment) in config.selected_environments(env) {
        let targets = Targets::new(environment, classes_by_package.get(&caller.name));
        for binding in targets.iter() {
            result.bindings.push(binding.name.to_owned());
            let package = match binding.script {
                None => caller.name.as_str(),
                Some(script) => match packages.get(script) {
                    Some(package) => *package,
                    None => continue,
                },
            };
            let Some(classes) = classes_by_package.get(package) else {
                continue;
            };
            let bound = match binding_class(workspace, package, classes, binding.class_name) {
                Some(class) => vec![class],
                None => classes
                    .iter()
                    .filter(|class| match binding.class_name {
                        Some(name) => class.name == name,
                        None => class.extends == crate::types::ClassKind::WorkerEntrypoint,
                    })
                    .collect(),
            };
            for class in bound {
                names_by_class
                    .entry((package, class.name.as_str()))
                    .or_default()
                    .insert(binding.name.to_owned());
            }
        }
    }
    for ((package, name), names) in names_by_class {
        let classes = &classes_by_package[package];
        let by_name = class_index(classes);
        let exported = exported_binding(name);
        // Prefer the configured name when a class can be reached both ways.
        let configured: Vec<_> = names
            .iter()
            .filter(|name| **name != exported)
            .cloned()
            .collect();
        let names = if configured.is_empty() {
            vec![exported]
        } else {
            configured
        };
        for class in classes.iter().filter(|class| class.name == name) {
            result.add_class(&names, class, &by_name);
        }
    }
    result.bindings.sort();
    result.bindings.dedup();
    Ok(result)
}

pub fn analyze_forwards_compat_impacts(
    base_workspace: &WorkspaceInfo,
    head_workspace: &WorkspaceInfo,
    base_classes_by_package: &FxHashMap<String, Vec<ClassDefinition>>,
    head_classes_by_package: &FxHashMap<String, Vec<ClassDefinition>>,
    caller_results: &FxHashMap<String, CallerDetectionResult>,
    env: Option<&str>,
) -> crate::Result<Vec<ForwardsCompatImpact>> {
    let mut coverage = WorkspaceCoverage::new(true, false);
    let impacts = analyze_forwards_compat_impacts_with_coverage(
        base_workspace,
        head_workspace,
        base_classes_by_package,
        head_classes_by_package,
        caller_results,
        env,
        &mut coverage,
    )?;
    coverage.ensure_complete()?;
    Ok(impacts)
}

pub fn analyze_forwards_compat_impacts_with_coverage(
    base_workspace: &WorkspaceInfo,
    head_workspace: &WorkspaceInfo,
    base_classes_by_package: &FxHashMap<String, Vec<ClassDefinition>>,
    head_classes_by_package: &FxHashMap<String, Vec<ClassDefinition>>,
    caller_results: &FxHashMap<String, CallerDetectionResult>,
    env: Option<&str>,
    coverage: &mut WorkspaceCoverage,
) -> crate::Result<Vec<ForwardsCompatImpact>> {
    let mut impacts = Vec::new();

    let deployed_names = worker_names(base_workspace, env)?;
    let proposed_names = worker_names(head_workspace, env)?;

    let callers = caller_results.iter().filter_map(|(name, calls)| {
        let config = head_workspace.get_package(name)?.wrangler_config.as_ref()?;
        Some((name, calls, config))
    });
    let environments = callers.flat_map(|(name, calls, config)| {
        config
            .selected_environments(env)
            .map(move |(env, config)| (name, calls, env, config))
    });

    for (caller_package, caller_detection, env_name, env_config) in environments {
        let _span =
            tracing::debug_span!("forwards_compat_caller", package = %caller_package).entered();

        let bindings = Targets::new(env_config, head_classes_by_package.get(caller_package));
        let targets: FxHashMap<_, _> = bindings
            .iter()
            .map(|binding| (binding.name, (binding.script, binding.class_name)))
            .collect();

        let calls = caller_detection
            .call_sites
            .iter()
            .map(|site| (site.binding_name.as_str(), &site.callee_method));

        let unresolved_calls = &caller_detection.unresolved_receiver_locations_by_method;
        let bindings_by_method = if unresolved_calls.is_empty() {
            FxHashMap::default()
        } else {
            index_binding_methods(
                &targets,
                caller_package,
                head_workspace,
                &proposed_names,
                head_classes_by_package,
            )
        };
        let candidates = unresolved_calls.keys().flat_map(|method| {
            bindings_by_method
                .get(method.as_str())
                .into_iter()
                .flatten()
                .map(move |&binding| (binding, method))
        });

        let mut seen = FxHashSet::default();
        for (binding, method) in calls.chain(candidates) {
            if !seen.insert((binding, method)) {
                continue;
            }
            let Some(&(script, target_class)) = targets.get(binding) else {
                continue;
            };
            // Every Worker answers fetch(), including ones without an entrypoint class.
            if target_class.is_none() && method == "fetch" {
                continue;
            }
            let target = script.unwrap_or(caller_package);
            let unresolved = || crate::TenetError::UnresolvedBinding {
                caller: caller_package.clone(),
                binding: binding.to_string(),
                target: target_class
                    .map_or_else(|| target.to_string(), |name| format!("{target}.{name}")),
            };
            let deployed_package = script.map_or(Some(caller_package.as_str()), |name| {
                deployed_names.get(name).copied()
            });
            let Some(callee_package) = deployed_package else {
                if proposed_names
                    .get(target)
                    .is_some_and(|package| !base_workspace.packages.contains_key(*package))
                {
                    continue;
                }
                return Err(unresolved());
            };
            if !base_workspace.packages.contains_key(callee_package) {
                continue;
            }
            let base_classes = base_classes_by_package
                .get(callee_package)
                .ok_or_else(unresolved)?;
            let head_classes = head_classes_by_package
                .get(callee_package)
                .map_or(&[][..], Vec::as_slice);
            let deployed_class =
                binding_class(base_workspace, callee_package, base_classes, target_class);
            let proposed_class =
                binding_class(head_workspace, callee_package, head_classes, target_class);

            let deployed = deployed_class.and_then(|class| {
                rpc_methods(class, base_classes)
                    .get(method.as_str())
                    .copied()
            });
            let proposed = proposed_class.and_then(|class| {
                rpc_methods(class, head_classes)
                    .get(method.as_str())
                    .copied()
            });
            let breaking_change = match (deployed_class, proposed_class, target_class) {
                (Some(class), ..)
                    if deployed.is_none()
                        && proposed.is_none()
                        && has_unread_parent(class, base_classes) =>
                {
                    None
                }
                (Some(class), ..) => forward_change(class, method, deployed, proposed),
                (None, Some(class), Some(name))
                    if base_classes.iter().all(|class| class.name != name)
                        && !may_export(base_workspace, callee_package, name) =>
                {
                    let is_local = callee_package == caller_package.as_str();
                    (!is_local || !is_new_local_object(class, base_classes, head_classes)).then(
                        || ForwardsBreakingChange::ClassNotInBase {
                            method_name: method.to_string(),
                            class_name: name.to_string(),
                        },
                    )
                }
                _ => return Err(unresolved()),
            };
            let Some(breaking_change) = breaking_change else {
                continue;
            };
            let is_candidate_binding = bindings_by_method
                .get(method.as_str())
                .is_some_and(|bindings| bindings.contains(binding));
            if let Some(locations) = unresolved_calls
                .get(method)
                .filter(|_| is_candidate_binding)
            {
                coverage.record_unresolved(CallerRevision::Head, caller_package, method, locations);
            }

            let mut affected_call_sites: Vec<_> = caller_detection
                .call_sites
                .iter()
                .filter(|site| site.binding_name == binding && &site.callee_method == method)
                .cloned()
                .collect();
            if let (Some(deployed), ForwardsBreakingChange::SignatureMismatch { changes, .. }) =
                (deployed, &breaking_change)
            {
                affected_call_sites
                    .retain_mut(|site| call_at_risk(site, deployed, proposed, changes));
            }
            if affected_call_sites.is_empty() {
                continue;
            }
            impacts.push(ForwardsCompatImpact {
                caller_package: caller_package.clone(),
                callee_package: callee_package.to_owned(),
                binding_name: binding.to_string(),
                breaking_change,
                affected_call_sites,
                environment: env_name.map(String::from),
            });
        }
    }

    Ok(impacts)
}

fn index_binding_methods<'a>(
    targets: &FxHashMap<&'a str, (Option<&str>, Option<&str>)>,
    caller_package: &str,
    workspace: &WorkspaceInfo,
    packages: &FxHashMap<String, &str>,
    classes_by_package: &'a FxHashMap<String, Vec<ClassDefinition>>,
) -> FxHashMap<&'a str, FxHashSet<&'a str>> {
    let mut bindings_by_method = FxHashMap::default();
    for (&binding, &(script, name)) in targets {
        let package = match script {
            None => caller_package,
            Some(script) => {
                let Some(package) = packages.get(script) else {
                    continue;
                };
                *package
            }
        };
        let Some(classes) = classes_by_package.get(package) else {
            continue;
        };
        let Some(class) = binding_class(workspace, package, classes, name) else {
            continue;
        };

        for method in rpc_methods(class, classes).into_keys() {
            bindings_by_method
                .entry(method)
                .or_insert_with(FxHashSet::default)
                .insert(binding);
        }
    }
    bindings_by_method
}

fn awaited_result(method: &MethodSignature) -> Option<&ResolvedType> {
    if !method.overloads.is_empty() {
        return None;
    }
    let mut result = method.implementation.as_ref()?.return_type.as_deref()?;
    loop {
        match crate::differ::unwrap_named(result) {
            ResolvedType::Promise(inner) => result = inner,
            value => return Some(value),
        }
    }
}

fn result_at_risk(
    site: &mut RpcCallSite,
    deployed: &MethodSignature,
    proposed: Option<&MethodSignature>,
) -> bool {
    let fields = match &site.result_use {
        ResultUse::Discarded => return false,
        ResultUse::Unknown => return true,
        ResultUse::Fields(fields) => fields,
    };

    let Some(ResolvedType::Object(new)) = proposed.and_then(awaited_result) else {
        return true;
    };
    let old = awaited_result(deployed);
    let mut unknown = false;
    for field in fields {
        let Some(expected) = new.properties.iter().find(|prop| prop.name == *field) else {
            unknown = true;
            continue;
        };
        let old = match old {
            Some(ResolvedType::Void) => {
                site.incompatibility = Some(format!(
                    "deployed method returns void; cannot read '{field}'"
                ));
                return true;
            }
            Some(ResolvedType::Object(object)) => object,
            _ => return true,
        };
        let compatible = match old.properties.iter().find(|prop| prop.name == *field) {
            None => expected.optional,
            Some(prop) => {
                (!prop.optional || expected.optional)
                    && crate::differ::check_covariant_compatibility(&expected.type_, &prop.type_)
                        .is_none()
            }
        };
        if !compatible {
            site.incompatibility = Some(format!("deployed result does not guarantee '{field}'"));
            return true;
        }
    }
    unknown
}

fn call_at_risk(
    site: &mut RpcCallSite,
    method: &MethodSignature,
    proposed: Option<&MethodSignature>,
    changes: &[BreakingChange],
) -> bool {
    let return_changed =
        |change: &BreakingChange| matches!(change, BreakingChange::ReturnTypeChanged { .. });
    let result_risk = changes.iter().any(return_changed) && result_at_risk(site, method, proposed);
    if changes.iter().all(return_changed) {
        return result_risk;
    }

    let Some(signature) = &method.implementation else {
        return true;
    };
    if !method.overloads.is_empty() || signature.parameters.iter().any(|param| param.rest) {
        return true;
    }
    let proposed_parameters = proposed
        .and_then(|method| method.implementation.as_ref())
        .map_or(&[][..], |signature| &signature.parameters);
    let mut unknown = false;
    for (index, parameter) in signature.parameters.iter().enumerate() {
        let accepts = |actual: &ResolvedType| {
            parameter
                .type_
                .as_ref()
                .is_none_or(|expected| is_assignable(actual, expected))
        };
        let proposed_type = proposed_parameters
            .get(index)
            .and_then(|parameter| parameter.type_.as_ref());
        // The caller was checked against the proposed type
        let unchanged = proposed_type.is_some_and(accepts);
        let rejected = match site.arguments.get(index) {
            None => match site.arguments.last() {
                Some(PassedArgument::Unknown) => {
                    unknown = true;
                    false
                }
                _ => !parameter.optional,
            },
            Some(_) if unchanged => false,
            Some(PassedArgument::Literal(actual)) => !accepts(actual),
            Some(PassedArgument::Typed(actual)) => {
                let actual = match (proposed_type, &parameter.type_) {
                    (Some(proposed), Some(deployed)) => {
                        without_unchanged_properties(actual, proposed, deployed)
                    }
                    _ => actual.clone(),
                };
                unknown |= !with_known_names(&actual, proposed_parameters)
                    .is_some_and(|actual| accepts(&actual));
                false
            }
            Some(PassedArgument::Unknown) => {
                unknown = true;
                false
            }
        };
        if rejected {
            site.incompatibility = Some(format!(
                "argument {} is not accepted by the deployed method",
                index + 1
            ));
            return true;
        }
    }
    unknown
        || result_risk
        || changes.iter().any(|change| {
            !matches!(
                change,
                BreakingChange::ReturnTypeChanged { .. }
                    | BreakingChange::ParameterTypeChanged { .. }
                    | BreakingChange::ParameterBecameRequired { .. }
                    | BreakingChange::ParameterAdded { .. }
            )
        })
}

/// Give each property the deployed type if that accepts everything the proposed one does. What the
/// caller declares for it can be wider than both, for example behind a cast.
fn without_unchanged_properties(
    actual: &ResolvedType,
    proposed: &ResolvedType,
    deployed: &ResolvedType,
) -> ResolvedType {
    let mut actual = actual.clone();
    if let ResolvedType::Object(object) = &mut actual {
        for property in &mut object.properties {
            let access = |object_type: &ResolvedType| ResolvedType::IndexAccess {
                object_type: Box::new(object_type.clone()),
                index_type: Box::new(ResolvedType::StringLiteral(property.name.clone())),
            };
            let (proposed, deployed) = (access(proposed), access(deployed));
            if is_assignable(&proposed, &deployed) {
                property.type_ = deployed;
            }
        }
    }
    actual
}

/// The checker prints the names of an argument's type without their definitions. Take those from
/// the signature the call was written against, because the deployed one can define them otherwise.
fn with_known_names(actual: &ResolvedType, proposed: &[Parameter]) -> Option<ResolvedType> {
    fn define(ty: &ResolvedType, definitions: &mut FxHashMap<String, Option<ResolvedType>>) {
        if let ResolvedType::Named { name, .. } = ty {
            definitions
                .entry(name.clone())
                .and_modify(|known| {
                    if known.as_ref() != Some(ty) {
                        *known = None;
                    }
                })
                .or_insert_with(|| Some(ty.clone()));
        }
        ty.map_children(&mut |child| {
            define(child, definitions);
            ResolvedType::Unknown
        });
    }

    fn resolve(
        ty: &ResolvedType,
        definitions: &FxHashMap<String, Option<ResolvedType>>,
    ) -> Option<ResolvedType> {
        match ty {
            ResolvedType::Any | ResolvedType::TypeOf(_) => return None,
            ResolvedType::TypeReference { name, .. }
                if !is_utility_type(name) && !is_builtin(name) =>
            {
                return definitions.get(name)?.clone();
            }
            _ => {}
        }
        let mut known = true;
        let resolved = ty.map_children(&mut |child| {
            resolve(child, definitions).unwrap_or_else(|| {
                known = false;
                ResolvedType::Unknown
            })
        });
        known.then_some(resolved)
    }

    let mut definitions = FxHashMap::default();
    for parameter in proposed {
        if let Some(ty) = &parameter.type_ {
            define(ty, &mut definitions);
        }
    }
    resolve(actual, &definitions)
}

fn rpc_methods<'a>(
    class: &'a ClassDefinition,
    classes: &'a [ClassDefinition],
) -> FxHashMap<&'a str, &'a crate::types::MethodSignature> {
    let by_name = class_index(classes);
    crate::differ::effective_methods(class, &by_name)
}

/// A class such as `Sandbox` inherits methods from a package that Tenet doesn't extract.
fn has_unread_parent(class: &ClassDefinition, classes: &[ClassDefinition]) -> bool {
    let by_name = class_index(classes);
    let mut seen = FxHashSet::default();
    let mut parent = class.extends_name.as_str();
    while let Some(class) = by_name.get(parent) {
        if !seen.insert(parent) {
            break;
        }
        parent = &class.extends_name;
    }
    crate::types::ClassKind::from_base_class(parent).is_none()
}

fn forward_change(
    class: &ClassDefinition,
    name: &str,
    deployed: Option<&crate::types::MethodSignature>,
    proposed: Option<&crate::types::MethodSignature>,
) -> Option<ForwardsBreakingChange> {
    let Some(deployed) = deployed else {
        return Some(ForwardsBreakingChange::MethodNotInBase {
            method_name: name.to_string(),
            class_name: class.name.clone(),
        });
    };
    let changes = crate::differ::compare_method_signatures(
        &class.name,
        &class.file_path,
        proposed?,
        deployed,
        class,
    );
    if changes.is_empty() {
        return None;
    }
    Some(ForwardsBreakingChange::SignatureMismatch {
        method_name: name.to_string(),
        class_name: class.name.clone(),
        changes,
    })
}

pub fn analyze_forwards_compat_without_callsites(
    base_classes: &[ClassDefinition],
    head_classes: &[ClassDefinition],
    package_name: &str,
) -> Vec<ForwardsCompatImpact> {
    let mut impacts = Vec::new();

    for (head, base) in crate::differ::matched_classes(head_classes, base_classes) {
        for method in &head.methods {
            let deployed = base.and_then(|class| {
                rpc_methods(class, base_classes)
                    .get(method.name.as_str())
                    .copied()
            });
            let Some(breaking_change) =
                forward_change(base.unwrap_or(head), &method.name, deployed, Some(method))
            else {
                continue;
            };
            impacts.push(ForwardsCompatImpact {
                caller_package: package_name.to_string(),
                callee_package: package_name.to_string(),
                binding_name: head.name.clone(),
                breaking_change,
                affected_call_sites: Vec::new(),
                environment: None,
            });
        }
    }

    impacts
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{ClassKind, StubSource};
    use crate::workspace::{WorkspaceManager, WorkspacePackage};
    use crate::wrangler::{
        DurableObjectBinding, DurableObjectsConfig, EnvironmentConfig, WranglerConfig,
    };
    use std::collections::HashMap;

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

    fn make_call_site(binding: &str, method: &str, func: &str) -> RpcCallSite {
        RpcCallSite {
            arguments: Vec::new(),
            result_use: ResultUse::Unknown,
            incompatibility: None,
            file_path: "src/index.ts".to_string(),
            caller_function: func.to_string(),
            line: 10,
            column: 5,
            binding_name: binding.to_string(),
            ambiguous_bindings: Vec::new(),
            callee_method: method.to_string(),
            stub_source: StubSource::DirectEnvAccess,
        }
    }

    #[test]
    fn class_removal_affects_all_methods_on_target_binding() {
        let calls = CallerDetectionResult {
            call_sites: vec![
                make_call_site("API", "read", "handler"),
                make_call_site("API", "write", "handler"),
                make_call_site("OTHER", "read", "handler"),
            ],
            ..Default::default()
        };
        let removed = BreakingChange::ClassRemoved {
            class_name: "Api".into(),
            file_path: "index.ts".into(),
            package_name: None,
        };
        let property = BreakingChange::TypeDefinitionPropertyRemoved {
            type_name: "Item".into(),
            property_name: "id".into(),
            file_path: "index.ts".into(),
            package_name: None,
            location: None,
        };
        let member = BreakingChange::EnumMemberRemoved {
            enum_name: "State".into(),
            member_name: "Active".into(),
            file_path: "index.ts".into(),
            package_name: None,
            location: None,
        };

        let sites = |change: &BreakingChange| find_affected_call_sites(Some(&calls), "API", change);
        let affected = sites(&removed);
        assert_eq!(affected.len(), 2);
        assert!(affected.iter().all(|site| site.binding_name == "API"));
        assert_eq!(affected[0].callee_method, "read");
        assert_eq!(affected[1].callee_method, "write");
        assert!(sites(&property).is_empty());
        assert!(sites(&member).is_empty());
    }

    // Helper to create a workspace with packages
    fn make_workspace(packages: Vec<(&str, Option<&[(&str, &str)]>)>) -> WorkspaceInfo {
        let mut pkg_map = HashMap::new();
        for (pkg_name, bindings) in packages {
            let services = bindings
                .unwrap_or_default()
                .iter()
                .map(|(binding, service)| ServiceBinding {
                    binding: binding.to_string(),
                    service: service.to_string(),
                    entrypoint: None,
                })
                .collect();
            let wrangler_config = Some(WranglerConfig {
                name: Some(pkg_name.to_string()),
                main: PathBuf::from("src/index.ts"),
                default_env: EnvironmentConfig {
                    effective_name: pkg_name.to_string(),
                    services,
                    durable_objects: None,
                },
                is_cloudflare_config: false,
                environments: HashMap::new(),
            });

            pkg_map.insert(
                pkg_name.to_string(),
                WorkspacePackage {
                    name: pkg_name.to_string(),
                    path: PathBuf::from(format!("packages/{}", pkg_name)),
                    entry_point: Some(PathBuf::from("src/index.ts")),
                    dependencies: HashMap::new(),
                    is_worker: true,
                    assets_only: false,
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

    fn user_workspace() -> WorkspaceInfo {
        make_workspace(vec![
            ("api-gateway", Some(&[("USER_SERVICE", "user-service")])),
            ("user-service", None),
        ])
    }

    fn object_workspace(script: &str, binding: &str, class: &str) -> WorkspaceInfo {
        let mut workspace = make_workspace(vec![("api-gateway", None), (script, None)]);
        let gateway = workspace.packages.get_mut("api-gateway").unwrap();
        let config = gateway.wrangler_config.as_mut().unwrap();
        config.default_env.durable_objects = Some(DurableObjectsConfig {
            bindings: vec![DurableObjectBinding {
                name: binding.to_string(),
                class_name: class.to_string(),
                script_name: Some(script.to_string()),
            }],
        });
        workspace
    }

    fn gateway_impacts(
        workspace: &WorkspaceInfo,
        callee: &str,
        classes: Vec<ClassDefinition>,
        call_sites: Vec<RpcCallSite>,
    ) -> crate::Result<Vec<ForwardsCompatImpact>> {
        let classes = [(callee.to_string(), classes)].into_iter().collect();
        let callers = [(
            "api-gateway".to_string(),
            CallerDetectionResult {
                call_sites,
                ..Default::default()
            },
        )]
        .into_iter()
        .collect();
        analyze_forwards_compat_impacts(workspace, workspace, &classes, &classes, &callers, None)
    }

    fn assert_missing_methods(impacts: &[ForwardsCompatImpact], expected: &[(&str, &str)]) {
        let mut missing = Vec::new();
        for impact in impacts {
            let ForwardsBreakingChange::MethodNotInBase {
                class_name,
                method_name,
            } = &impact.breaking_change
            else {
                panic!("expected missing method, got {:?}", impact.breaking_change);
            };
            missing.push((class_name.as_str(), method_name.as_str()));
        }
        missing.sort_unstable();
        assert_eq!(missing, expected);
    }

    #[test]
    fn test_forwards_compat_new_method() {
        let impacts = gateway_impacts(
            &user_workspace(),
            "user-service",
            vec![make_class("UserWorker", &["foo", "bar"])],
            vec![
                make_call_site("USER_SERVICE", "foo", "handleFoo"),
                make_call_site("USER_SERVICE", "newMethod", "handleNew"),
            ],
        )
        .unwrap();

        assert_eq!(impacts.len(), 1);
        assert_eq!(impacts[0].caller_package, "api-gateway");
        assert_eq!(impacts[0].callee_package, "user-service");
        assert_eq!(impacts[0].binding_name, "USER_SERVICE");
        assert_missing_methods(&impacts, &[("UserWorker", "newMethod")]);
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

        let head_workspace = user_workspace();

        // No base classes for user-service (it's new)
        let base_classes: FxHashMap<String, Vec<ClassDefinition>> = FxHashMap::default();

        let mut caller_results: FxHashMap<String, CallerDetectionResult> = FxHashMap::default();
        caller_results.insert(
            "api-gateway".to_string(),
            CallerDetectionResult {
                call_sites: vec![make_call_site("USER_SERVICE", "newMethod", "handleNew")],
                ..Default::default()
            },
        );

        let impacts = analyze_forwards_compat_impacts(
            &base_workspace,
            &head_workspace,
            &base_classes,
            &base_classes,
            &caller_results,
            None,
        )
        .unwrap();

        // Should be empty - callee package doesn't exist in base
        assert!(impacts.is_empty());
    }

    #[test]
    fn test_forwards_compat_rejects_ambiguous_service() {
        let impacts = gateway_impacts(
            &user_workspace(),
            "user-service",
            vec![
                make_class("UserWorker", &["foo"]),
                make_class("AdminWorker", &["admin"]),
            ],
            vec![make_call_site("USER_SERVICE", "newMethod", "handleNew")],
        );

        assert!(matches!(
            impacts,
            Err(crate::TenetError::UnresolvedBinding { .. })
        ));
    }

    #[test]
    fn test_forwards_compat_do_binding_with_class() {
        let workspace = object_workspace("user-service", "USER_DO", "UserDO");
        let impacts = gateway_impacts(
            &workspace,
            "user-service",
            vec![
                make_class("UserDO", &["getData"]),
                make_class("AdminDO", &["admin"]),
            ],
            vec![make_call_site("USER_DO", "newMethod", "handleNew")],
        )
        .unwrap();
        assert_missing_methods(&impacts, &[("UserDO", "newMethod")]);
    }

    #[test]
    fn test_forwards_compat_existing_method_no_impact() {
        let impacts = gateway_impacts(
            &user_workspace(),
            "user-service",
            vec![make_class("UserWorker", &["foo", "bar"])],
            vec![make_call_site("USER_SERVICE", "foo", "handleFoo")],
        )
        .unwrap();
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
        assert_missing_methods(&impacts, &[("UserWorker", "bar")]);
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

        assert_missing_methods(&impacts, &[("UserWorker", "bar"), ("UserWorker", "foo")]);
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

        assert_missing_methods(&impacts, &[("ClassA", "newA"), ("ClassB", "newB")]);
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

        let names = crate::differ::effective_methods(&child, &by_name);

        assert!(names.contains_key("midMethod"));
        assert!(names.contains_key("baseMethod"));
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

        let names = crate::differ::effective_methods(&a, &by_name);

        assert!(names.contains_key("aMethod"));
        assert!(names.contains_key("bMethod"));
    }

    #[test]
    fn test_forwards_compat_inherited_method_no_false_positive() {
        let workspace = object_workspace("rooms", "CHAT_ROOMS", "ChatRoom");
        let impacts = gateway_impacts(
            &workspace,
            "rooms",
            vec![
                make_class("BaseRoom", &["getData"]),
                make_subclass("ChatRoom", "BaseRoom", &[]),
            ],
            vec![
                make_call_site("CHAT_ROOMS", "getData", "handleMessage"),
                make_call_site("CHAT_ROOMS", "trulyMissing", "handleMessage"),
            ],
        )
        .unwrap();
        assert_missing_methods(&impacts, &[("ChatRoom", "trulyMissing")]);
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
