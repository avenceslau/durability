//! Cross-package type usage tracking and service binding impact analysis.
//!
//! This module handles:
//! - Tracking which packages define types used in JSRPC signatures
//! - Analyzing service bindings to detect cross-worker breaking changes
//! - Correlating breaking changes with call sites in callers
//! - Generating service binding impact reports

use rustc_hash::FxHashMap;

use crate::types::{
    BreakingChange, CallerDetectionResult, ClassDefinition, ForwardsBreakingChange,
    ForwardsCompatImpact, MethodSignature, PackageResult, ResolvedType, ResultUse, RpcCallSite,
    ServiceBindingImpact,
};
use crate::workspace::WorkspaceInfo;
use crate::wrangler::ServiceBinding;

pub fn analyze_service_binding_impacts(
    workspace: &WorkspaceInfo,
    package_results: &[PackageResult],
    env: Option<&str>,
) -> crate::Result<Vec<ServiceBindingImpact>> {
    analyze_service_binding_impacts_with_callers(
        workspace,
        package_results,
        &FxHashMap::default(),
        &FxHashMap::default(),
        env,
    )
}

pub fn analyze_service_binding_impacts_with_callers(
    workspace: &WorkspaceInfo,
    package_results: &[PackageResult],
    caller_results: &FxHashMap<String, CallerDetectionResult>,
    base_classes: &FxHashMap<String, Vec<ClassDefinition>>,
    env: Option<&str>,
) -> crate::Result<Vec<ServiceBindingImpact>> {
    let mut impacts = Vec::new();

    // Build a map of worker name -> package result
    let mut worker_results: FxHashMap<&str, &PackageResult> = FxHashMap::default();
    for result in package_results {
        // Map both the package name and worker name to the result
        worker_results.insert(&result.package_name, result);
    }

    let worker_name_to_package = worker_names(workspace, env)?;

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
            for service_binding in &env_config.services {
                // Find the target worker package
                let callee_pkg_name = worker_name_to_package
                    .get(&service_binding.service)
                    .copied()
                    .map(str::to_owned);
                let Some(callee_name) = callee_pkg_name else {
                    continue;
                };

                // Check if the callee has any breaking changes
                let Some(callee_result) = worker_results.get(callee_name.as_str()) else {
                    continue;
                };

                let classes = base_classes.get(&callee_name);
                let target = service_binding.entrypoint.as_deref().or_else(|| {
                    default_entrypoint(workspace, &callee_name, classes?)
                        .map(|class| class.name.as_str())
                });
                for change in &callee_result.breaking_changes {
                    if target.is_some_and(|name| name != change.class_name()) {
                        continue;
                    }
                    if let (None, Some(classes)) = (target, classes) {
                        let is_worker = classes.iter().any(|class| {
                            class.extends == crate::types::ClassKind::WorkerEntrypoint
                                && class.name == change.class_name()
                        });
                        if !is_worker {
                            continue;
                        }
                        return Err(crate::TenetError::UnresolvedBinding {
                            caller: caller_pkg.name.clone(),
                            binding: service_binding.binding.clone(),
                            target: callee_name,
                        });
                    }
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
                        change,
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

            if let Some(do_config) = &env_config.durable_objects {
                for do_binding in &do_config.bindings {
                    let callee_name = match &do_binding.script_name {
                        None => caller_pkg.name.clone(),
                        Some(script) => {
                            let Some(package) = worker_name_to_package
                                .get(script)
                                .copied()
                                .map(str::to_owned)
                            else {
                                continue;
                            };
                            package
                        }
                    };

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
                        let affected_call_sites =
                            find_affected_call_sites(caller_detection, &do_binding.name, change);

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

    for impact in &impacts {
        let Some(calls) = caller_results.get(&impact.caller_package) else {
            continue;
        };
        if !impact.affected_call_sites.is_empty() || calls.unresolved_calls.is_empty() {
            continue;
        }

        let change = &impact.breaking_change;
        let unresolved = match change.method_name() {
            Some(method) => calls.unresolved_calls.get_key_value(method),
            None => base_classes
                .get(&impact.callee_package)
                .and_then(|classes| {
                    let class = classes
                        .iter()
                        .find(|class| class.name == change.class_name())?;
                    calls
                        .unresolved_calls
                        .iter()
                        .find(|(method, _)| rpc_method(class, classes, method).is_some())
                }),
        };
        if let Some((method, location)) = unresolved {
            return Err(crate::TenetError::UnresolvedCaller {
                revision: "base",
                caller: impact.caller_package.clone(),
                method: method.clone(),
                location: location.clone(),
            });
        }
    }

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
        let environments = std::iter::once(config.get_env_config(env))
            .chain(config.environments.values().filter(|_| env.is_none()));
        for environment in environments {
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
    let package = workspace.get_package(package)?;
    let dir = workspace.package_path(package).canonicalize().ok()?;
    let path = dir
        .join(&package.wrangler_config.as_ref()?.main)
        .canonicalize()
        .ok()?;
    let relative = path.strip_prefix(&dir).ok()?;
    let source = std::fs::read_to_string(&path).ok()?;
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

pub fn analyze_forwards_compat_impacts(
    base_workspace: &WorkspaceInfo,
    head_workspace: &WorkspaceInfo,
    base_classes_by_package: &FxHashMap<String, Vec<ClassDefinition>>,
    head_classes_by_package: &FxHashMap<String, Vec<ClassDefinition>>,
    caller_results: &FxHashMap<String, CallerDetectionResult>,
    env: Option<&str>,
) -> crate::Result<Vec<ForwardsCompatImpact>> {
    let mut impacts = Vec::new();

    let deployed_names = worker_names(base_workspace, env)?;
    let proposed_names = worker_names(head_workspace, env)?;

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
            let mut targets = FxHashMap::default();
            for service in &env_config.services {
                targets.insert(
                    service.binding.as_str(),
                    (
                        Some(service.service.as_str()),
                        service.entrypoint.as_deref(),
                    ),
                );
            }
            if let Some(objects) = &env_config.durable_objects {
                for binding in &objects.bindings {
                    targets.insert(
                        binding.name.as_str(),
                        (
                            binding.script_name.as_deref(),
                            Some(binding.class_name.as_str()),
                        ),
                    );
                }
            }

            let calls = caller_detection
                .call_sites
                .iter()
                .map(|site| (site.binding_name.as_str(), &site.callee_method, None));

            let proposed_method = |script: Option<&str>, name: Option<&str>, method: &str| {
                let package = match script {
                    Some(script) => *proposed_names.get(script)?,
                    None => caller_package,
                };
                let classes = head_classes_by_package.get(package)?;
                let class = binding_class(head_workspace, package, classes, name)?;
                rpc_method(class, classes, method)
            };

            let candidates =
                caller_detection
                    .unresolved_calls
                    .iter()
                    .flat_map(|(method, location)| {
                        targets
                            .keys()
                            .map(move |&binding| (binding, method, Some(location)))
                    });

            for (binding, method, unknown_receiver) in calls.chain(candidates) {
                let Some(&(script, target_class)) = targets.get(binding) else {
                    continue;
                };
                if unknown_receiver.is_some()
                    && proposed_method(script, target_class, method).is_none()
                {
                    continue;
                }

                let target = script.unwrap_or(caller_package);
                let unresolved = || crate::TenetError::UnresolvedBinding {
                    caller: caller_package.clone(),
                    binding: binding.to_string(),
                    target: target_class
                        .map_or_else(|| target.to_string(), |name| format!("{target}.{name}")),
                };
                let callee_package = match script {
                    None => caller_package.clone(),
                    Some(script) => match deployed_names.get(script) {
                        Some(package) => (*package).to_owned(),
                        None if proposed_names.get(script).is_some_and(|package| {
                            !base_workspace.packages.contains_key(*package)
                        }) =>
                        {
                            continue
                        }
                        None => return Err(unresolved()),
                    },
                };
                if !base_workspace.packages.contains_key(&callee_package) {
                    continue;
                }
                let base_classes = base_classes_by_package
                    .get(&callee_package)
                    .ok_or_else(unresolved)?;
                let target_class_def =
                    binding_class(base_workspace, &callee_package, base_classes, target_class)
                        .ok_or_else(unresolved)?;

                let key = (
                    caller_package.clone(),
                    callee_package.clone(),
                    binding.to_owned(),
                    method.clone(),
                    env_name.map(String::from),
                );
                if unknown_receiver.is_none() && !seen_impacts.insert(key) {
                    continue;
                }

                let deployed = rpc_method(target_class_def, base_classes, method);
                let proposed = head_classes_by_package
                    .get(&callee_package)
                    .and_then(|classes| {
                        let class = match target_class {
                            Some(name) => classes.iter().find(|class| class.name == name),
                            None => default_entrypoint(head_workspace, &callee_package, classes),
                        }?;
                        rpc_method(class, classes, method)
                    });
                let Some(breaking_change) =
                    forward_change(target_class_def, method, deployed, proposed)
                else {
                    continue;
                };
                if let Some(location) = unknown_receiver {
                    return Err(crate::TenetError::UnresolvedCaller {
                        revision: "head",
                        caller: caller_package.clone(),
                        method: method.clone(),
                        location: location.clone(),
                    });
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
                    callee_package,
                    binding_name: binding.to_string(),
                    breaking_change,
                    affected_call_sites,
                    environment: env_name.map(String::from),
                });
            }
        }
    }

    Ok(impacts)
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

    let (Some(args), Some(signature)) = (&site.literal_arguments, &method.implementation) else {
        return true;
    };
    if !method.overloads.is_empty() || signature.parameters.iter().any(|param| param.rest) {
        return true;
    }
    for (index, parameter) in signature.parameters.iter().enumerate() {
        let Some(expected) = &parameter.type_ else {
            return true;
        };
        let rejected = match args.get(index) {
            None => !parameter.optional,
            Some(actual) => {
                crate::differ::check_contravariant_compatibility(actual, expected).is_some()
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
    result_risk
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

fn rpc_method<'a>(
    class: &'a ClassDefinition,
    classes: &'a [ClassDefinition],
    name: &str,
) -> Option<&'a crate::types::MethodSignature> {
    let by_name = classes
        .iter()
        .map(|class| (class.name.as_str(), class))
        .collect();
    crate::differ::effective_methods(class, &by_name)
        .get(name)
        .copied()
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
            let deployed = base.and_then(|class| rpc_method(class, base_classes, &method.name));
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

    fn make_call_site(binding: &str, method: &str, func: &str) -> RpcCallSite {
        RpcCallSite {
            literal_arguments: None,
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

    fn assert_missing_methods(impacts: &[ForwardsCompatImpact], expected: &[(&str, &str)]) {
        let mut missing: Vec<_> = impacts
            .iter()
            .map(|impact| match &impact.breaking_change {
                ForwardsBreakingChange::MethodNotInBase {
                    class_name,
                    method_name,
                } => (class_name.as_str(), method_name.as_str()),
                ForwardsBreakingChange::SignatureMismatch { .. } => {
                    panic!("expected missing method")
                }
            })
            .collect();
        missing.sort_unstable();
        assert_eq!(missing, expected);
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

        assert_eq!(impacts.len(), 1);
        assert_eq!(impacts[0].caller_package, "api-gateway");
        assert_eq!(impacts[0].callee_package, "user-service");
        assert_eq!(impacts[0].binding_name, "USER_SERVICE");
        match &impacts[0].breaking_change {
            ForwardsBreakingChange::SignatureMismatch { .. } => panic!("expected missing method"),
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
        );

        assert!(matches!(
            impacts,
            Err(crate::TenetError::UnresolvedBinding { .. })
        ));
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

        // Should detect the issue - we know the DO binding targets UserDO
        assert_eq!(impacts.len(), 1);
        match &impacts[0].breaking_change {
            ForwardsBreakingChange::SignatureMismatch { .. } => panic!("expected missing method"),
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

        // Should be empty - foo exists in base
        assert!(impacts.is_empty());
    }

    #[test]
    fn test_forwards_compat_without_callsites_new_method() {
        let base_classes = vec![make_class("UserWorker", &["foo"])];
        let head_classes = vec![make_class("UserWorker", &["foo", "bar"])];

        let impacts =
            analyze_forwards_compat_without_callsites(&base_classes, &head_classes, "user-service");

        assert_eq!(impacts.len(), 1);
        assert_eq!(impacts[0].binding_name, "UserWorker");
        match &impacts[0].breaking_change {
            ForwardsBreakingChange::SignatureMismatch { .. } => panic!("expected missing method"),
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
        let base_classes = vec![];
        let head_classes = vec![make_class("UserWorker", &["foo", "bar"])];

        let impacts =
            analyze_forwards_compat_without_callsites(&base_classes, &head_classes, "user-service");

        assert_missing_methods(&impacts, &[("UserWorker", "bar"), ("UserWorker", "foo")]);
    }

    #[test]
    fn test_forwards_compat_without_callsites_multiple_classes() {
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

        // Only the genuinely missing method should be reported; the inherited
        // getData() must not produce a false positive.
        assert_eq!(impacts.len(), 1);
        match &impacts[0].breaking_change {
            ForwardsBreakingChange::SignatureMismatch { .. } => panic!("expected missing method"),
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
