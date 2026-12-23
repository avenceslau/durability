//! Breaking change detection and type compatibility checking.

use crate::types::{
    BreakingChange, ClassDefinition, EnumDefinition, InterfaceDefinition, MethodSignature,
    ObjectType, OverloadSignature, Parameter, ResolvedType, TypeAliasDefinition, TypeParameter,
};
#[cfg(test)]
use crate::types::{ClassKind, FunctionSignature, ObjectProperty};
use rustc_hash::FxHashMap;
use std::cell::Cell;
use tracing::{debug, info, instrument, trace};

const COMPARE_MAX_DEPTH: usize = 64;

thread_local! {
    static COMPARE_DEPTH: Cell<usize> = const { Cell::new(0) };
    static DEPTH_EXCEEDED: Cell<bool> = const { Cell::new(false) };
}

pub fn check_comparison_depth() -> crate::Result<()> {
    if DEPTH_EXCEEDED.take() {
        return Err(crate::TenetError::ComparisonDepthExceeded);
    }
    Ok(())
}

/// RAII depth guard for recursive type comparisons. Returns `None` at max depth.
struct CompareDepthGuard;

impl CompareDepthGuard {
    fn enter() -> Option<Self> {
        COMPARE_DEPTH.with(|d| {
            let current = d.get();
            if current > COMPARE_MAX_DEPTH {
                DEPTH_EXCEEDED.set(true);
                None
            } else {
                d.set(current + 1);
                Some(CompareDepthGuard)
            }
        })
    }
}

impl Drop for CompareDepthGuard {
    fn drop(&mut self) {
        COMPARE_DEPTH.with(|d| d.set(d.get() - 1));
    }
}

/// Unwrap Named types to get the underlying resolved type for comparison.
/// This allows structural comparison of types while preserving names for error messages.
pub(crate) fn unwrap_named(ty: &ResolvedType) -> &ResolvedType {
    unwrap_named_depth(ty, 0)
}

fn unwrap_named_depth(ty: &ResolvedType, depth: usize) -> &ResolvedType {
    if depth > COMPARE_MAX_DEPTH {
        DEPTH_EXCEEDED.set(true);
        return ty;
    }
    match ty {
        ResolvedType::Named { resolved, .. } => unwrap_named_depth(resolved, depth + 1),
        other => other,
    }
}

fn is_type_reference(ty: &ResolvedType) -> bool {
    matches!(
        ty,
        ResolvedType::Named { .. } | ResolvedType::TypeReference { .. }
    )
}

fn same_type_identity(a: &ResolvedType, b: &ResolvedType) -> bool {
    match (a, b) {
        (
            ResolvedType::Named {
                name: a_name,
                type_arguments: a_args,
                ..
            }
            | ResolvedType::TypeReference {
                name: a_name,
                type_arguments: a_args,
            },
            ResolvedType::Named {
                name: b_name,
                type_arguments: b_args,
                ..
            }
            | ResolvedType::TypeReference {
                name: b_name,
                type_arguments: b_args,
            },
        ) => {
            a_name == b_name
                && a_args.len() == b_args.len()
                && a_args
                    .iter()
                    .zip(b_args.iter())
                    .all(|(a, b)| same_type_identity(a, b))
        }
        (ResolvedType::Array(a), ResolvedType::Array(b))
        | (ResolvedType::Promise(a), ResolvedType::Promise(b))
        | (ResolvedType::Readonly(a), ResolvedType::Readonly(b))
        | (ResolvedType::KeyOf(a), ResolvedType::KeyOf(b)) => same_type_identity(a, b),
        (ResolvedType::Union(a_members), ResolvedType::Union(b_members))
        | (ResolvedType::Intersection(a_members), ResolvedType::Intersection(b_members)) => {
            a_members.len() == b_members.len()
                && a_members
                    .iter()
                    .all(|a| b_members.iter().any(|b| same_type_identity(a, b)))
        }
        (ResolvedType::Tuple(a_elements), ResolvedType::Tuple(b_elements)) => {
            a_elements.len() == b_elements.len()
                && a_elements.iter().zip(b_elements.iter()).all(|(a, b)| {
                    a.optional == b.optional
                        && a.rest == b.rest
                        && same_type_identity(&a.type_, &b.type_)
                })
        }
        _ => types_equal(a, b),
    }
}

fn contextualize_type_change(
    old_type: &ResolvedType,
    new_type: &ResolvedType,
    reason: String,
) -> String {
    if reason.starts_with("Type '") || reason.starts_with("Type changed from '") {
        reason
    } else if same_type_identity(old_type, new_type) {
        format!("Type '{}': {}", old_type, reason)
    } else if is_type_reference(old_type) && is_type_reference(new_type) {
        format!(
            "Type changed from '{}' to '{}': {}",
            old_type, new_type, reason
        )
    } else {
        reason
    }
}

/// Check if one type is a Named (resolved) type and the other is a TypeReference
/// (unresolved) with the same name. This handles asymmetric resolution where
/// one side had node_modules available for full resolution and the other didn't.
fn named_matches_type_reference(a: &ResolvedType, b: &ResolvedType) -> bool {
    match (a, b) {
        (
            ResolvedType::Named {
                name: named_name,
                type_arguments: named_args,
                ..
            },
            ResolvedType::TypeReference {
                name: ref_name,
                type_arguments: ref_args,
            },
        )
        | (
            ResolvedType::TypeReference {
                name: ref_name,
                type_arguments: ref_args,
            },
            ResolvedType::Named {
                name: named_name,
                type_arguments: named_args,
                ..
            },
        ) => {
            named_name == ref_name
                && named_args.len() == ref_args.len()
                && named_args
                    .iter()
                    .zip(ref_args.iter())
                    .all(|(a, b)| types_equal(a, b))
        }
        _ => false,
    }
}

pub(crate) fn matched_classes<'a>(
    base: &'a [ClassDefinition],
    head: &'a [ClassDefinition],
) -> impl Iterator<Item = (&'a ClassDefinition, Option<&'a ClassDefinition>)> {
    let mut counts = FxHashMap::default();
    for class in base {
        *counts.entry(&class.name).or_insert(0) += 1;
    }
    let mut candidates = FxHashMap::default();
    for class in head {
        candidates
            .entry(&class.name)
            .or_insert_with(Vec::new)
            .push(class);
    }
    base.iter().map(move |old| {
        let new = candidates
            .get(&old.name)
            .and_then(|classes| match classes.as_slice() {
                [only] if counts[&old.name] == 1 => Some(*only),
                _ => classes
                    .iter()
                    .copied()
                    .find(|class| class.file_path == old.file_path),
            });
        (old, new)
    })
}

pub fn class_count(base: &[ClassDefinition], head: &[ClassDefinition]) -> usize {
    let matched = matched_classes(base, head)
        .filter(|(_, new)| new.is_some())
        .count();
    base.len() + head.len() - matched
}

pub(crate) fn class_index<'a>(
    classes: impl IntoIterator<Item = &'a ClassDefinition>,
) -> FxHashMap<&'a str, &'a ClassDefinition> {
    classes
        .into_iter()
        .map(|class| (class.name.as_str(), class))
        .collect()
}

/// The class and the classes it inherits from, nearest first.
pub(crate) fn lineage<'a>(name: &'a str, classes: &'a [ClassDefinition]) -> Vec<&'a str> {
    let by_name = class_index(classes);
    let mut names = vec![name];
    while let Some(class) = names.last().and_then(|name| by_name.get(name)) {
        if names.contains(&class.extends_name.as_str()) {
            break;
        }
        names.push(&class.extends_name);
    }
    names
}

/// Compare two sets of class definitions and detect breaking changes.
#[instrument(level = "info", skip(base_classes, head_classes), fields(base_count = base_classes.len(), head_count = head_classes.len()))]
pub fn compare_classes(
    base_classes: &[ClassDefinition],
    head_classes: &[ClassDefinition],
) -> Vec<BreakingChange> {
    let mut changes = Vec::new();

    let base_map = class_index(base_classes);
    let head_map = class_index(head_classes);

    // Check each class in base
    for (base_class, matched) in matched_classes(base_classes, head_classes) {
        let name = &base_class.name;
        if let Some(head_class) = matched {
            // Class exists in both - compare methods
            debug!(class = %name, "Comparing class");
            let class_changes = compare_class_methods(base_class, head_class, &base_map, &head_map);
            if !class_changes.is_empty() {
                debug!(class = %name, change_count = class_changes.len(), "Found breaking changes in class");
            }
            changes.extend(class_changes);
        } else {
            changes.push(BreakingChange::ClassRemoved {
                class_name: base_class.name.clone(),
                file_path: base_class.file_path.clone(),
                package_name: None,
            });
        }
    }

    info!(total_changes = changes.len(), "Class comparison complete");
    changes
}

pub(crate) fn effective_methods<'a>(
    class: &'a ClassDefinition,
    classes: &FxHashMap<&str, &'a ClassDefinition>,
) -> FxHashMap<&'a str, &'a MethodSignature> {
    let mut methods = FxHashMap::default();
    let mut seen = rustc_hash::FxHashSet::default();
    let mut current = Some(class);
    while let Some(owner) = current {
        if !seen.insert(&owner.name) {
            break;
        }
        for method in &owner.methods {
            methods.entry(method.name.as_str()).or_insert(method);
        }
        current = classes.get(owner.extends_name.as_str()).copied();
    }
    methods
}

fn compare_class_methods(
    base: &ClassDefinition,
    head: &ClassDefinition,
    base_classes: &FxHashMap<&str, &ClassDefinition>,
    head_classes: &FxHashMap<&str, &ClassDefinition>,
) -> Vec<BreakingChange> {
    let mut changes = Vec::new();
    let base_methods = effective_methods(base, base_classes);
    let head_methods = effective_methods(head, head_classes);

    trace!(
        base_method_count = base_methods.len(),
        head_method_count = head_methods.len(),
        "Comparing methods"
    );

    // Check each method in base
    for (name, base_method) in &base_methods {
        // An unchanged inheritance edge is checked once at its declaring class.
        if base.extends_name == head.extends_name
            && !base
                .methods
                .iter()
                .chain(&head.methods)
                .any(|method| method.name == *name)
        {
            continue;
        }
        match head_methods.get(name) {
            Some(head_method) => {
                // Method exists in both - compare signatures
                trace!(method = %name, "Comparing method signatures");
                changes.extend(compare_method_signatures(
                    &base.name,
                    &head.file_path,
                    base_method,
                    head_method,
                    head,
                ));
            }
            None => {
                // Method removed
                debug!(method = %name, "Method removed");
                changes.push(BreakingChange::MethodRemoved {
                    class_name: base.name.clone(),
                    method_name: name.to_string(),
                    file_path: head.file_path.clone(),
                    package_name: None,
                    location: head.span,
                });
            }
        }
    }

    // Check for methods that became private (new methods are not breaking)
    // This is already handled by MethodRemoved if method goes from public to private

    changes
}

/// Compare two method signatures for breaking changes.
pub(crate) fn compare_method_signatures(
    class_name: &str,
    file_path: &str,
    base: &MethodSignature,
    head: &MethodSignature,
    _head_class: &ClassDefinition,
) -> Vec<BreakingChange> {
    let mut changes = Vec::new();

    // Compare overloads if present
    if !base.overloads.is_empty() {
        changes.extend(compare_overloads(
            class_name,
            file_path,
            &base.name,
            &base.overloads,
            &head.overloads,
        ));
    }

    // Compare implementation signatures
    if let (Some(base_impl), Some(head_impl)) = (&base.implementation, &head.implementation) {
        // Compare type parameters
        changes.extend(compare_type_parameters(
            class_name,
            file_path,
            &base.name,
            &base_impl.type_parameters,
            &head_impl.type_parameters,
        ));

        // Compare parameters
        changes.extend(compare_parameters(
            class_name,
            file_path,
            &base.name,
            &base_impl.parameters,
            &head_impl.parameters,
        ));

        // Compare return types
        if let Some(reason) = check_return_type_compatibility(
            base_impl.return_type.as_deref(),
            head_impl.return_type.as_deref(),
        ) {
            changes.push(BreakingChange::ReturnTypeChanged {
                class_name: class_name.to_string(),
                method_name: base.name.clone(),
                file_path: file_path.to_string(),
                old_type: base_impl
                    .return_type
                    .as_ref()
                    .map(|t| t.to_string())
                    .unwrap_or_else(|| "void".to_string()),
                new_type: head_impl
                    .return_type
                    .as_ref()
                    .map(|t| t.to_string())
                    .unwrap_or_else(|| "void".to_string()),
                reason,
                package_name: None,
                location: head.span,
            });
        }
    }

    changes
}

/// Compare overload signatures.
fn compare_overloads(
    class_name: &str,
    file_path: &str,
    method_name: &str,
    base_overloads: &[OverloadSignature],
    head_overloads: &[OverloadSignature],
) -> Vec<BreakingChange> {
    let mut changes = Vec::new();

    // Check for removed overloads
    for base_overload in base_overloads {
        let found = head_overloads
            .iter()
            .any(|head_overload| overload_compatible(base_overload, head_overload));

        if !found {
            changes.push(BreakingChange::OverloadRemoved {
                class_name: class_name.to_string(),
                method_name: method_name.to_string(),
                file_path: file_path.to_string(),
                signature: format!("{}{}", method_name, base_overload),
                package_name: None,
                location: None, // Overloads don't have individual spans tracked
            });
        }
    }

    changes
}

/// Check if a head overload is compatible with a base overload.
fn overload_compatible(base: &OverloadSignature, head: &OverloadSignature) -> bool {
    // Check parameter count compatibility
    let base_required = base
        .parameters
        .iter()
        .filter(|p| !p.optional && !p.rest)
        .count();
    let head_required = head
        .parameters
        .iter()
        .filter(|p| !p.optional && !p.rest)
        .count();

    if head_required > base_required {
        return false;
    }

    // Check parameter types (contravariant)
    for (i, base_param) in base.parameters.iter().enumerate() {
        if let Some(head_param) = head.parameters.get(i) {
            if let (Some(base_type), Some(head_type)) = (&base_param.type_, &head_param.type_) {
                if check_contravariant_compatibility(base_type, head_type).is_some() {
                    return false;
                }
            }
        } else if !base_param.optional && !base_param.rest {
            // Base has more required params
            return false;
        }
    }

    // Check return type (covariant)
    match (&base.return_type, &head.return_type) {
        (Some(base_rt), Some(head_rt)) => check_covariant_compatibility(base_rt, head_rt).is_none(),
        (Some(_), None) => false, // Removing return type is breaking
        _ => true,
    }
}

/// Compare type parameters for breaking changes.
fn compare_type_parameters(
    class_name: &str,
    file_path: &str,
    method_name: &str,
    base_params: &[TypeParameter],
    head_params: &[TypeParameter],
) -> Vec<BreakingChange> {
    let mut changes = Vec::new();

    for (i, base_param) in base_params.iter().enumerate() {
        if let Some(head_param) = head_params.get(i) {
            // Check constraint changes
            match (&base_param.constraint, &head_param.constraint) {
                (None, Some(_)) => {
                    // Adding a constraint is breaking
                    changes.push(BreakingChange::TypeParameterConstraintChanged {
                        class_name: class_name.to_string(),
                        method_name: method_name.to_string(),
                        file_path: file_path.to_string(),
                        type_param_name: base_param.name.clone(),
                        old_constraint: None,
                        new_constraint: head_param.constraint.as_ref().map(|t| t.to_string()),
                        package_name: None,
                        location: None, // Type parameters don't have individual spans tracked
                    });
                }
                (Some(base_constraint), Some(head_constraint))
                    // Check if constraint became more restrictive
                    if check_contravariant_compatibility(base_constraint, head_constraint).is_some()
                    => {
                        changes.push(BreakingChange::TypeParameterConstraintChanged {
                            class_name: class_name.to_string(),
                            method_name: method_name.to_string(),
                            file_path: file_path.to_string(),
                            type_param_name: base_param.name.clone(),
                            old_constraint: Some(base_constraint.to_string()),
                            new_constraint: Some(head_constraint.to_string()),
                            package_name: None,
                            location: None, // Type parameters don't have individual spans tracked
                        });
                    }
                _ => {} // Removing constraint is fine
            }
        }
    }

    changes
}

/// Compare parameters for breaking changes.
fn compare_parameters(
    class_name: &str,
    file_path: &str,
    method_name: &str,
    base_params: &[Parameter],
    head_params: &[Parameter],
) -> Vec<BreakingChange> {
    let mut changes = Vec::new();

    let base_required: Vec<_> = base_params
        .iter()
        .enumerate()
        .filter(|(_, p)| !p.optional && !p.rest)
        .collect();
    let head_required: Vec<_> = head_params
        .iter()
        .enumerate()
        .filter(|(_, p)| !p.optional && !p.rest)
        .collect();

    // Check for removed parameters (from required list)
    for (i, base_param) in &base_required {
        let found = head_required.iter().any(|(_, hp)| {
            hp.name == base_param.name
                || head_params.get(*i).map(|p| &p.name) == Some(&base_param.name)
        });

        if !found && *i < head_params.len() {
            // Parameter exists but at different position or became optional - check type
        } else if *i >= head_params.len() {
            changes.push(BreakingChange::ParameterRemoved {
                class_name: class_name.to_string(),
                method_name: method_name.to_string(),
                file_path: file_path.to_string(),
                param_name: base_param.name.clone(),
                param_index: *i,
                package_name: None,
                location: base_param.span,
            });
        }
    }

    // Check for added required parameters
    for (i, head_param) in &head_required {
        if *i >= base_params.len() {
            // New required parameter added
            changes.push(BreakingChange::ParameterAdded {
                class_name: class_name.to_string(),
                method_name: method_name.to_string(),
                file_path: file_path.to_string(),
                param_name: head_param.name.clone(),
                param_index: *i,
                package_name: None,
                location: head_param.span,
            });
        } else if let Some(base_param) = base_params.get(*i) {
            // Check if optional param became required
            if base_param.optional && !head_param.optional {
                changes.push(BreakingChange::ParameterBecameRequired {
                    class_name: class_name.to_string(),
                    method_name: method_name.to_string(),
                    file_path: file_path.to_string(),
                    param_name: head_param.name.clone(),
                    param_index: *i,
                    package_name: None,
                    location: head_param.span,
                });
            }
        }
    }

    // Check parameter type changes (comparing by position)
    for (i, base_param) in base_params.iter().enumerate() {
        if let Some(head_param) = head_params.get(i) {
            match (&base_param.type_, &head_param.type_) {
                (Some(base_type), Some(head_type)) => {
                    if let Some(reason) = check_contravariant_compatibility(base_type, head_type) {
                        changes.push(BreakingChange::ParameterTypeChanged {
                            class_name: class_name.to_string(),
                            method_name: method_name.to_string(),
                            file_path: file_path.to_string(),
                            param_name: base_param.name.clone(),
                            old_type: base_type.to_string(),
                            new_type: head_type.to_string(),
                            reason,
                            package_name: None,
                            location: head_param.span,
                        });
                    }
                }
                (Some(base_type), None) => {
                    // Type removed (became any) - this widens, so not breaking for params
                    let _ = base_type;
                }
                (None, Some(head_type)) => {
                    // Type added - this narrows, could be breaking
                    changes.push(BreakingChange::ParameterTypeChanged {
                        class_name: class_name.to_string(),
                        method_name: method_name.to_string(),
                        file_path: file_path.to_string(),
                        param_name: base_param.name.clone(),
                        old_type: "any".to_string(),
                        new_type: head_type.to_string(),
                        reason: "Parameter type narrowed from 'any' to specific type".to_string(),
                        package_name: None,
                        location: head_param.span,
                    });
                }
                _ => {}
            }
        }
    }

    changes
}

/// Check return type compatibility for breaking changes.
fn check_return_type_compatibility(
    base: Option<&ResolvedType>,
    head: Option<&ResolvedType>,
) -> Option<String> {
    match (base, head) {
        (Some(base_type), Some(head_type)) => check_covariant_compatibility(base_type, head_type),
        (Some(_), None) => {
            // Return type removed - becomes void which is narrowing
            None
        }
        (None, Some(head_type)) => {
            // Return type added - could be widening if it includes undefined
            if matches!(head_type, ResolvedType::Void | ResolvedType::Undefined) {
                None
            } else {
                Some(format!(
                    "Return type added where none existed - callers may not expect '{}'",
                    head_type
                ))
            }
        }
        (None, None) => None,
    }
}

/// Check covariant compatibility (for return types).
/// Returns Some(reason) if the change is breaking.
#[instrument(level = "trace", skip_all, fields(old = %old_type, new = %new_type))]
pub fn check_covariant_compatibility(
    old_type: &ResolvedType,
    new_type: &ResolvedType,
) -> Option<String> {
    check_covariant_compatibility_inner(old_type, new_type)
        .map(|reason| contextualize_type_change(old_type, new_type, reason))
}

fn check_covariant_compatibility_inner(
    old_type: &ResolvedType,
    new_type: &ResolvedType,
) -> Option<String> {
    let _guard = CompareDepthGuard::enter()?;

    // Same types are always compatible
    if types_equal(old_type, new_type) {
        trace!("Types are equal, compatible");
        return None;
    }

    // Debug: if display strings are equal but types_equal returned false, log details
    let old_str = old_type.to_string();
    let new_str = new_type.to_string();
    if old_str == new_str {
        debug!(
            old_display = %old_str,
            old_debug = ?old_type,
            new_debug = ?new_type,
            "Types display identically but types_equal returned false"
        );
    }

    // Handle cross-variant: after types_equal already checked Named-vs-TypeReference at
    // the top level, we still need to handle the case where unwrapped types mismatch because
    // one side resolved through node_modules and the other didn't. If a Named type matches
    // a TypeReference by name, treat them as compatible (same type, different resolution depth).
    if named_matches_type_reference(old_type, new_type) {
        return None;
    }

    // Unwrap Named types to compare their underlying resolved types
    let old_unwrapped = unwrap_named(old_type);
    let new_unwrapped = unwrap_named(new_type);

    match (old_unwrapped, new_unwrapped) {
        // Any/Unknown on old side always compatible (was already permissive)
        (ResolvedType::Any, _) | (ResolvedType::Unknown, _) => None,

        // New type becoming any/unknown is widening (breaking for return types)
        (_, ResolvedType::Any) => {
            Some("Return type widened to 'any' - callers may receive unexpected values".to_string())
        }
        (_, ResolvedType::Unknown) => {
            Some("Return type widened to 'unknown' - callers must handle unknown type".to_string())
        }

        // Void/Undefined handling
        (ResolvedType::Void, ResolvedType::Undefined)
        | (ResolvedType::Undefined, ResolvedType::Void) => None,

        // Union: new type must not add members
        (ResolvedType::Union(old_members), ResolvedType::Union(new_members)) => {
            // Check if new union has members not in old union
            for new_member in new_members {
                let mut same_type_reason = None;
                let mut renamed_type_reason = None;
                let found =
                    old_members.iter().any(|old_member| {
                        match check_covariant_compatibility(old_member, new_member) {
                            None => true,
                            Some(reason) => {
                                if same_type_identity(old_member, new_member) {
                                    same_type_reason = Some(reason);
                                } else if is_type_reference(old_member)
                                    && is_type_reference(new_member)
                                    && check_covariant_compatibility(new_member, old_member)
                                        .is_none()
                                {
                                    renamed_type_reason.get_or_insert(reason);
                                }
                                false
                            }
                        }
                    });
                if !found {
                    return Some(same_type_reason.or(renamed_type_reason).unwrap_or_else(|| {
                        format!(
                            "Return type union widened - '{}' added to union",
                            new_member
                        )
                    }));
                }
            }
            None
        }

        // Old was not a union, new is a union - widening
        (old, ResolvedType::Union(new_members)) => {
            // Check if old type is in the new union
            let old_in_union = new_members
                .iter()
                .any(|m| check_covariant_compatibility(old, m).is_none());
            if old_in_union && new_members.len() > 1 {
                Some(format!(
                    "Return type widened from '{}' to union '{}'",
                    old, new_type
                ))
            } else if !old_in_union {
                Some(format!(
                    "Return type changed from '{}' to '{}'",
                    old, new_type
                ))
            } else {
                None
            }
        }

        // Narrowing a union to single type is OK
        (ResolvedType::Union(_), _new) => None,

        // Promise: check inner type
        (ResolvedType::Promise(old_inner), ResolvedType::Promise(new_inner)) => {
            check_covariant_compatibility(old_inner, new_inner)
        }

        // Array: check element type
        (ResolvedType::Array(old_elem), ResolvedType::Array(new_elem)) => {
            check_covariant_compatibility(old_elem, new_elem)
        }

        // Tuple: check element types and length
        (ResolvedType::Tuple(old_elems), ResolvedType::Tuple(new_elems)) => {
            if new_elems.len() < old_elems.len() {
                return Some("Tuple shortened - callers may access missing elements".to_string());
            }
            for (i, (old_elem, new_elem)) in old_elems.iter().zip(new_elems.iter()).enumerate() {
                if let Some(reason) =
                    check_covariant_compatibility(&old_elem.type_, &new_elem.type_)
                {
                    return Some(format!("Tuple element {}: {}", i, reason));
                }
            }
            None
        }

        // Object: new can have more properties, but not fewer required ones
        (ResolvedType::Object(old_obj), ResolvedType::Object(new_obj)) => {
            check_object_covariant(old_obj, new_obj)
        }

        // Function types: contravariant in params, covariant in return
        (ResolvedType::Function(old_func), ResolvedType::Function(new_func)) => {
            // Check return type (covariant)
            if let (Some(old_ret), Some(new_ret)) = (&old_func.return_type, &new_func.return_type) {
                if let Some(reason) = check_covariant_compatibility(old_ret, new_ret) {
                    return Some(format!("Function return type: {}", reason));
                }
            }
            // Check parameters (contravariant - swapped!)
            for (i, old_param) in old_func.parameters.iter().enumerate() {
                if let Some(new_param) = new_func.parameters.get(i) {
                    if let (Some(old_type), Some(new_type)) = (&old_param.type_, &new_param.type_) {
                        // For function params in a return type, we check contravariance
                        if let Some(reason) = check_contravariant_compatibility(new_type, old_type)
                        {
                            return Some(format!(
                                "Function parameter '{}': {}",
                                old_param.name, reason
                            ));
                        }
                    }
                }
            }
            None
        }

        // Conditional types: structural comparison
        (
            ResolvedType::Conditional {
                check_type: old_check,
                extends_type: old_extends,
                true_type: old_true,
                false_type: old_false,
            },
            ResolvedType::Conditional {
                check_type: new_check,
                extends_type: new_extends,
                true_type: new_true,
                false_type: new_false,
            },
        ) => {
            if !types_equal(old_check, new_check)
                || !types_equal(old_extends, new_extends)
                || check_covariant_compatibility(old_true, new_true).is_some()
                || check_covariant_compatibility(old_false, new_false).is_some()
            {
                Some("Conditional type structure changed".to_string())
            } else {
                None
            }
        }

        // Type references: compare by name and arguments
        (
            ResolvedType::TypeReference {
                name: old_name,
                type_arguments: old_args,
            },
            ResolvedType::TypeReference {
                name: new_name,
                type_arguments: new_args,
            },
        ) => {
            if old_name != new_name {
                Some(format!(
                    "Type changed from '{}' to '{}'",
                    old_name, new_name
                ))
            } else if old_args.len() != new_args.len() {
                Some("Type argument count changed".to_string())
            } else {
                for (old_arg, new_arg) in old_args.iter().zip(new_args.iter()) {
                    if let Some(reason) = check_covariant_compatibility(old_arg, new_arg) {
                        return Some(format!("Type argument: {}", reason));
                    }
                }
                None
            }
        }

        // Literals
        (ResolvedType::StringLiteral(old_s), ResolvedType::StringLiteral(new_s)) => {
            if old_s != new_s {
                Some(format!(
                    "String literal changed from '{}' to '{}'",
                    old_s, new_s
                ))
            } else {
                None
            }
        }

        (ResolvedType::NumberLiteral(old_n), ResolvedType::NumberLiteral(new_n)) => {
            if old_n != new_n {
                Some(format!(
                    "Number literal changed from {} to {}",
                    old_n, new_n
                ))
            } else {
                None
            }
        }

        (ResolvedType::BooleanLiteral(old_b), ResolvedType::BooleanLiteral(new_b)) => {
            if old_b != new_b {
                Some(format!(
                    "Boolean literal changed from {} to {}",
                    old_b, new_b
                ))
            } else {
                None
            }
        }

        // Literal to base type widening
        (ResolvedType::StringLiteral(_), ResolvedType::String) => {
            Some("Return type widened from string literal to string".to_string())
        }
        (ResolvedType::NumberLiteral(_), ResolvedType::Number) => {
            Some("Return type widened from number literal to number".to_string())
        }
        (ResolvedType::BooleanLiteral(_), ResolvedType::Boolean) => {
            Some("Return type widened from boolean literal to boolean".to_string())
        }

        // Base type to literal narrowing (OK)
        (ResolvedType::String, ResolvedType::StringLiteral(_)) => None,
        (ResolvedType::Number, ResolvedType::NumberLiteral(_)) => None,
        (ResolvedType::Boolean, ResolvedType::BooleanLiteral(_)) => None,

        // Intersection: flatten to effective object if possible, otherwise pairwise
        (ResolvedType::Intersection(old_members), ResolvedType::Intersection(new_members)) => {
            if let (Some(old_obj), Some(new_obj)) = (
                flatten_intersection_to_object(old_members),
                flatten_intersection_to_object(new_members),
            ) {
                return check_object_covariant(&old_obj, &new_obj);
            }
            // Fallback: pairwise — each old member must have a compatible new member
            for old_member in old_members {
                let found = new_members.iter().any(|new_member| {
                    check_covariant_compatibility(old_member, new_member).is_none()
                });
                if !found {
                    return Some(format!(
                        "Intersection member '{}' is no longer compatible",
                        old_member
                    ));
                }
            }
            None
        }

        // Different types
        _ => Some(format!(
            "Return type changed from '{}' to '{}'",
            old_type, new_type
        )),
    }
}

/// Try to flatten an intersection type into a single effective `ObjectType` by merging
/// all object-like members. Returns `None` if any member cannot be resolved to an object
/// (e.g., an unresolved `TypeReference`), in which case callers should fall back to
/// pairwise member comparison.
fn flatten_intersection_to_object(members: &[ResolvedType]) -> Option<ObjectType> {
    let mut merged_props = Vec::new();
    let mut index_sig = None;
    let mut call_sigs = Vec::new();
    let mut construct_sigs = Vec::new();

    for member in members {
        let unwrapped = unwrap_named(member);
        match unwrapped {
            ResolvedType::Object(obj) => {
                merged_props.extend(obj.properties.iter().cloned());
                if index_sig.is_none() {
                    index_sig = obj.index_signature.clone();
                }
                call_sigs.extend(obj.call_signatures.iter().cloned());
                construct_sigs.extend(obj.construct_signatures.iter().cloned());
            }
            ResolvedType::Intersection(nested) => {
                // Recursively flatten nested intersections
                let nested_obj = flatten_intersection_to_object(nested)?;
                merged_props.extend(nested_obj.properties);
                if index_sig.is_none() {
                    index_sig = nested_obj.index_signature;
                }
                call_sigs.extend(nested_obj.call_signatures);
                construct_sigs.extend(nested_obj.construct_signatures);
            }
            // Expand Pick<ObjectType, Keys> and Omit<ObjectType, Keys> inline
            ResolvedType::TypeReference {
                name,
                type_arguments,
            } if (name == "Pick" || name == "Omit") && type_arguments.len() == 2 => {
                let base_obj = try_resolve_type_to_object(&type_arguments[0])?;
                let keys = extract_string_literal_keys(&type_arguments[1]);
                if keys.is_empty() {
                    return None;
                }
                let is_pick = name == "Pick";
                let filtered: Vec<_> = base_obj
                    .properties
                    .into_iter()
                    .filter(|p| {
                        let name = p.name.as_str();
                        if is_pick {
                            keys.contains(&name)
                        } else {
                            !keys.contains(&name)
                        }
                    })
                    .collect();
                merged_props.extend(filtered);
            }
            _ => return None, // Non-object member; can't flatten
        }
    }

    if merged_props.is_empty() {
        None
    } else {
        Some(ObjectType {
            properties: merged_props,
            index_signature: index_sig,
            call_signatures: call_sigs,
            construct_signatures: construct_sigs,
        })
    }
}

/// Try to resolve a type to an ObjectType for use in intersection flattening.
fn try_resolve_type_to_object(ty: &ResolvedType) -> Option<ObjectType> {
    match unwrap_named(ty) {
        ResolvedType::Object(obj) => Some(obj.as_ref().clone()),
        ResolvedType::Intersection(members) => flatten_intersection_to_object(members),
        _ => None,
    }
}

/// Extract string literal keys from a type (for Pick/Omit second argument).
fn extract_string_literal_keys(ty: &ResolvedType) -> Vec<&str> {
    match ty {
        ResolvedType::StringLiteral(s) => {
            vec![s.trim_matches('"').trim_matches('\'')]
        }
        ResolvedType::Union(members) => members
            .iter()
            .flat_map(extract_string_literal_keys)
            .collect(),
        _ => vec![],
    }
}

/// Check object type covariance.
fn check_object_covariant(old_obj: &ObjectType, new_obj: &ObjectType) -> Option<String> {
    // Check that all old properties still exist
    for old_prop in &old_obj.properties {
        match new_obj.properties.iter().find(|p| p.name == old_prop.name) {
            None => {
                if !old_prop.optional {
                    return Some(format!("Required property `{}` removed", old_prop.name));
                }
            }
            Some(new_prop) => {
                // Check property type (covariant)
                if let Some(reason) =
                    check_covariant_compatibility(&old_prop.type_, &new_prop.type_)
                {
                    return Some(format!("Property `{}`: {}", old_prop.name, reason));
                }
                if !old_prop.optional && new_prop.optional {
                    return Some(format!(
                        "Required property `{}` became optional",
                        old_prop.name
                    ));
                }
            }
        }
    }
    None
}

/// Check contravariant compatibility (for parameters).
/// Returns Some(reason) if the change is breaking.
#[instrument(level = "trace", skip_all, fields(old = %old_type, new = %new_type))]
pub fn check_contravariant_compatibility(
    old_type: &ResolvedType,
    new_type: &ResolvedType,
) -> Option<String> {
    check_contravariant_compatibility_inner(old_type, new_type)
        .map(|reason| contextualize_type_change(old_type, new_type, reason))
}

fn check_contravariant_compatibility_inner(
    old_type: &ResolvedType,
    new_type: &ResolvedType,
) -> Option<String> {
    let _guard = CompareDepthGuard::enter()?;

    // Same types are always compatible
    if types_equal(old_type, new_type) {
        trace!("Types are equal, compatible");
        return None;
    }

    // Handle cross-variant: Named type matching a TypeReference by name means same type
    // with different resolution depth (e.g., one side had node_modules, other didn't).
    if named_matches_type_reference(old_type, new_type) {
        return None;
    }

    // Unwrap Named types to compare their underlying resolved types
    let old_type = unwrap_named(old_type);
    let new_type = unwrap_named(new_type);

    match (old_type, new_type) {
        // New type becoming any/unknown is widening (OK for params)
        (_, ResolvedType::Any) | (_, ResolvedType::Unknown) => None,

        // Old type was any/unknown, new is specific - narrowing (breaking)
        (ResolvedType::Any, new) => Some(format!(
            "Parameter type narrowed from 'any' to '{}' - some callers may fail",
            new
        )),
        (ResolvedType::Unknown, new) => Some(format!(
            "Parameter type narrowed from 'unknown' to '{}' - some callers may fail",
            new
        )),

        // Union handling
        (ResolvedType::Union(old_members), ResolvedType::Union(new_members)) => {
            // For contravariance: new must accept all old members
            for old_member in old_members {
                let mut same_type_reason = None;
                let mut renamed_type_reason = None;
                let accepted = new_members.iter().any(|new_member| {
                    match check_contravariant_compatibility(old_member, new_member) {
                        None => true,
                        Some(reason) => {
                            if same_type_identity(old_member, new_member) {
                                same_type_reason = Some(reason);
                            } else if is_type_reference(old_member)
                                && is_type_reference(new_member)
                                && check_contravariant_compatibility(new_member, old_member)
                                    .is_none()
                            {
                                renamed_type_reason.get_or_insert(reason);
                            }
                            false
                        }
                    }
                });
                if !accepted {
                    return Some(same_type_reason.or(renamed_type_reason).unwrap_or_else(|| {
                        format!(
                            "Parameter type narrowed - '{}' no longer accepted",
                            old_member
                        )
                    }));
                }
            }
            None
        }

        // Old was union, new is not - narrowing
        (ResolvedType::Union(old_members), new) => {
            // Check if new type accepts all old union members
            let all_accepted = old_members
                .iter()
                .all(|m| check_contravariant_compatibility(m, new).is_none());
            if !all_accepted {
                Some(format!(
                    "Parameter type narrowed from '{}' to '{}'",
                    old_type, new
                ))
            } else {
                None
            }
        }

        // Old not union, new is union - widening (OK)
        (_old, ResolvedType::Union(_)) => None,

        // Promise: check inner type
        (ResolvedType::Promise(old_inner), ResolvedType::Promise(new_inner)) => {
            check_contravariant_compatibility(old_inner, new_inner)
        }

        // Array: check element type
        (ResolvedType::Array(old_elem), ResolvedType::Array(new_elem)) => {
            check_contravariant_compatibility(old_elem, new_elem)
        }

        // Object: new can require fewer properties, not more
        (ResolvedType::Object(old_obj), ResolvedType::Object(new_obj)) => {
            check_object_contravariant(old_obj, new_obj)
        }

        // Function types: params are covariant (double flip), return contravariant
        (ResolvedType::Function(old_func), ResolvedType::Function(new_func)) => {
            // In a contravariant position, function params become covariant
            for (i, old_param) in old_func.parameters.iter().enumerate() {
                if let Some(new_param) = new_func.parameters.get(i) {
                    if let (Some(old_type), Some(new_type)) = (&old_param.type_, &new_param.type_) {
                        if let Some(reason) = check_covariant_compatibility(old_type, new_type) {
                            return Some(format!(
                                "Callback parameter '{}': {}",
                                old_param.name, reason
                            ));
                        }
                    }
                }
            }
            // Return type becomes contravariant
            if let (Some(old_ret), Some(new_ret)) = (&old_func.return_type, &new_func.return_type) {
                if let Some(reason) = check_contravariant_compatibility(old_ret, new_ret) {
                    return Some(format!("Callback return type: {}", reason));
                }
            }
            None
        }

        // Type references
        (
            ResolvedType::TypeReference {
                name: old_name,
                type_arguments: old_args,
            },
            ResolvedType::TypeReference {
                name: new_name,
                type_arguments: new_args,
            },
        ) => {
            if old_name != new_name {
                Some(format!(
                    "Type changed from '{}' to '{}'",
                    old_name, new_name
                ))
            } else {
                // For type arguments, we'd need variance annotations to know
                // For now, treat as invariant
                for (old_arg, new_arg) in old_args.iter().zip(new_args.iter()) {
                    if !types_equal(old_arg, new_arg) {
                        return Some("Type arguments changed".to_string());
                    }
                }
                None
            }
        }

        // Literals - narrowing check
        (ResolvedType::String, ResolvedType::StringLiteral(s)) => {
            Some(format!("Parameter narrowed from string to literal '{}'", s))
        }
        (ResolvedType::Number, ResolvedType::NumberLiteral(n)) => {
            Some(format!("Parameter narrowed from number to literal {}", n))
        }
        (ResolvedType::Boolean, ResolvedType::BooleanLiteral(b)) => {
            Some(format!("Parameter narrowed from boolean to literal {}", b))
        }

        // Literal to base type - widening (OK)
        (ResolvedType::StringLiteral(_), ResolvedType::String) => None,
        (ResolvedType::NumberLiteral(_), ResolvedType::Number) => None,
        (ResolvedType::BooleanLiteral(_), ResolvedType::Boolean) => None,

        // Intersection: flatten to effective object if possible, otherwise pairwise
        (ResolvedType::Intersection(old_members), ResolvedType::Intersection(new_members)) => {
            if let (Some(old_obj), Some(new_obj)) = (
                flatten_intersection_to_object(old_members),
                flatten_intersection_to_object(new_members),
            ) {
                return check_object_contravariant(&old_obj, &new_obj);
            }
            // Fallback: pairwise — each old member must be accepted by some new member
            for old_member in old_members {
                let accepted = new_members.iter().any(|new_member| {
                    check_contravariant_compatibility(old_member, new_member).is_none()
                });
                if !accepted {
                    return Some(format!(
                        "Intersection member '{}' is no longer compatible",
                        old_member
                    ));
                }
            }
            None
        }

        // Different types
        _ => Some(format!(
            "Parameter type changed from '{}' to '{}'",
            old_type, new_type
        )),
    }
}

/// Check object type contravariance.
fn check_object_contravariant(old_obj: &ObjectType, new_obj: &ObjectType) -> Option<String> {
    // For contravariance: new object can have fewer required properties
    // but cannot add new required properties
    for new_prop in &new_obj.properties {
        let Some(old_prop) = old_obj.properties.iter().find(|p| p.name == new_prop.name) else {
            if new_prop.optional {
                continue;
            }
            return Some(format!(
                "New required property '{}' added to parameter",
                new_prop.name
            ));
        };
        if old_prop.optional && !new_prop.optional {
            return Some(format!("Property '{}' became required", new_prop.name));
        }
        if let Some(reason) = check_contravariant_compatibility(&old_prop.type_, &new_prop.type_) {
            return Some(format!("Property '{}': {}", new_prop.name, reason));
        }
    }
    None
}

/// Check structural equality of types.
fn types_equal(a: &ResolvedType, b: &ResolvedType) -> bool {
    let _guard = match CompareDepthGuard::enter() {
        Some(g) => g,
        None => return true,
    };

    // Handle cross-variant comparison: one side is Named (resolved) and the other
    // is TypeReference (unresolved). This happens when one side has node_modules
    // (allowing full type resolution) and the other doesn't (e.g., CI checkout
    // without dependencies installed). We compare by name and type arguments since
    // the underlying type is the same - it's just the resolution depth that differs.
    match (a, b) {
        (
            ResolvedType::Named {
                name: a_name,
                type_arguments: a_args,
                ..
            },
            ResolvedType::TypeReference {
                name: b_name,
                type_arguments: b_args,
            },
        )
        | (
            ResolvedType::TypeReference {
                name: b_name,
                type_arguments: b_args,
            },
            ResolvedType::Named {
                name: a_name,
                type_arguments: a_args,
                ..
            },
        ) => {
            return a_name == b_name
                && a_args.len() == b_args.len()
                && a_args
                    .iter()
                    .zip(b_args.iter())
                    .all(|(a, b)| types_equal(a, b));
        }
        _ => {}
    }

    // Unwrap Named types to compare their underlying resolved types
    let a = unwrap_named(a);
    let b = unwrap_named(b);

    match (a, b) {
        (ResolvedType::String, ResolvedType::String)
        | (ResolvedType::Number, ResolvedType::Number)
        | (ResolvedType::Boolean, ResolvedType::Boolean)
        | (ResolvedType::Null, ResolvedType::Null)
        | (ResolvedType::Undefined, ResolvedType::Undefined)
        | (ResolvedType::Void, ResolvedType::Void)
        | (ResolvedType::Never, ResolvedType::Never)
        | (ResolvedType::Any, ResolvedType::Any)
        | (ResolvedType::Unknown, ResolvedType::Unknown)
        | (ResolvedType::BigInt, ResolvedType::BigInt)
        | (ResolvedType::Symbol, ResolvedType::Symbol)
        | (ResolvedType::This, ResolvedType::This) => true,

        (ResolvedType::Array(a_inner), ResolvedType::Array(b_inner)) => {
            types_equal(a_inner, b_inner)
        }
        (ResolvedType::Promise(a_inner), ResolvedType::Promise(b_inner)) => {
            types_equal(a_inner, b_inner)
        }
        (ResolvedType::Readonly(a_inner), ResolvedType::Readonly(b_inner)) => {
            types_equal(a_inner, b_inner)
        }

        (ResolvedType::Union(a_members), ResolvedType::Union(b_members)) => {
            if a_members.len() != b_members.len() {
                return false;
            }
            a_members
                .iter()
                .all(|am| b_members.iter().any(|bm| types_equal(am, bm)))
        }

        (ResolvedType::Intersection(a_members), ResolvedType::Intersection(b_members)) => {
            if a_members.len() != b_members.len() {
                return false;
            }
            a_members
                .iter()
                .all(|am| b_members.iter().any(|bm| types_equal(am, bm)))
        }

        (ResolvedType::Tuple(a_elems), ResolvedType::Tuple(b_elems)) => {
            if a_elems.len() != b_elems.len() {
                return false;
            }
            a_elems.iter().zip(b_elems.iter()).all(|(ae, be)| {
                ae.optional == be.optional
                    && ae.rest == be.rest
                    && types_equal(&ae.type_, &be.type_)
            })
        }

        (ResolvedType::Object(a_obj), ResolvedType::Object(b_obj)) => {
            if a_obj.properties.len() != b_obj.properties.len() {
                return false;
            }
            a_obj.properties.iter().all(|ap| {
                b_obj.properties.iter().any(|bp| {
                    ap.name == bp.name
                        && ap.optional == bp.optional
                        && ap.readonly == bp.readonly
                        && types_equal(&ap.type_, &bp.type_)
                })
            })
        }

        (ResolvedType::Function(a_func), ResolvedType::Function(b_func)) => {
            if a_func.parameters.len() != b_func.parameters.len() {
                return false;
            }
            let params_equal =
                a_func
                    .parameters
                    .iter()
                    .zip(b_func.parameters.iter())
                    .all(|(ap, bp)| {
                        ap.optional == bp.optional
                            && ap.rest == bp.rest
                            && match (&ap.type_, &bp.type_) {
                                (Some(at), Some(bt)) => types_equal(at, bt),
                                (None, None) => true,
                                _ => false,
                            }
                    });
            let return_equal = match (&a_func.return_type, &b_func.return_type) {
                (Some(ar), Some(br)) => types_equal(ar, br),
                (None, None) => true,
                _ => false,
            };
            params_equal && return_equal
        }

        (
            ResolvedType::TypeReference {
                name: a_name,
                type_arguments: a_args,
            },
            ResolvedType::TypeReference {
                name: b_name,
                type_arguments: b_args,
            },
        ) => {
            a_name == b_name
                && a_args.len() == b_args.len()
                && a_args
                    .iter()
                    .zip(b_args.iter())
                    .all(|(a, b)| types_equal(a, b))
        }

        (ResolvedType::StringLiteral(a_s), ResolvedType::StringLiteral(b_s)) => a_s == b_s,
        (ResolvedType::NumberLiteral(a_n), ResolvedType::NumberLiteral(b_n)) => a_n == b_n,
        (ResolvedType::BooleanLiteral(a_b), ResolvedType::BooleanLiteral(b_b)) => a_b == b_b,

        // Template literal types
        (
            ResolvedType::TemplateLiteral {
                quasis: a_quasis,
                types: a_types,
            },
            ResolvedType::TemplateLiteral {
                quasis: b_quasis,
                types: b_types,
            },
        ) => {
            a_quasis == b_quasis
                && a_types.len() == b_types.len()
                && a_types
                    .iter()
                    .zip(b_types.iter())
                    .all(|(a, b)| types_equal(a, b))
        }

        // Conditional types
        (
            ResolvedType::Conditional {
                check_type: a_check,
                extends_type: a_extends,
                true_type: a_true,
                false_type: a_false,
            },
            ResolvedType::Conditional {
                check_type: b_check,
                extends_type: b_extends,
                true_type: b_true,
                false_type: b_false,
            },
        ) => {
            types_equal(a_check, b_check)
                && types_equal(a_extends, b_extends)
                && types_equal(a_true, b_true)
                && types_equal(a_false, b_false)
        }

        // Mapped types
        (
            ResolvedType::Mapped {
                type_parameter: a_param,
                constraint: a_constraint,
                template_type: a_template,
                readonly: a_readonly,
                optional: a_optional,
            },
            ResolvedType::Mapped {
                type_parameter: b_param,
                constraint: b_constraint,
                template_type: b_template,
                readonly: b_readonly,
                optional: b_optional,
            },
        ) => {
            a_param == b_param
                && a_readonly == b_readonly
                && a_optional == b_optional
                && types_equal(a_constraint, b_constraint)
                && types_equal(a_template, b_template)
        }

        // Index access types
        (
            ResolvedType::IndexAccess {
                object_type: a_obj,
                index_type: a_idx,
            },
            ResolvedType::IndexAccess {
                object_type: b_obj,
                index_type: b_idx,
            },
        ) => types_equal(a_obj, b_obj) && types_equal(a_idx, b_idx),

        // KeyOf types
        (ResolvedType::KeyOf(a_inner), ResolvedType::KeyOf(b_inner)) => {
            types_equal(a_inner, b_inner)
        }

        // TypeOf types
        (ResolvedType::TypeOf(a_name), ResolvedType::TypeOf(b_name)) => a_name == b_name,

        // Infer types
        (ResolvedType::Infer(a_name), ResolvedType::Infer(b_name)) => a_name == b_name,

        _ => false,
    }
}

// =============================================================================
// Type Definition Comparison (for snapshot-to-snapshot comparison)
// =============================================================================

/// Compare interfaces between two snapshots.
/// Detects breaking changes in interface definitions that could affect API consumers.
#[instrument(level = "info", skip(base_interfaces, head_interfaces), fields(base_count = base_interfaces.len(), head_count = head_interfaces.len()))]
pub fn compare_interfaces(
    base_interfaces: &[InterfaceDefinition],
    head_interfaces: &[InterfaceDefinition],
    file_path: &str,
) -> Vec<BreakingChange> {
    let mut changes = Vec::new();

    let base_map: FxHashMap<&str, &InterfaceDefinition> = base_interfaces
        .iter()
        .map(|i| (i.name.as_str(), i))
        .collect();
    let head_map: FxHashMap<&str, &InterfaceDefinition> = head_interfaces
        .iter()
        .map(|i| (i.name.as_str(), i))
        .collect();

    for (name, base_interface) in &base_map {
        if let Some(head_interface) = head_map.get(name) {
            debug!(interface = %name, "Comparing interface");
            changes.extend(compare_interface_properties(
                name,
                base_interface,
                head_interface,
                file_path,
            ));
        }
        // Note: Interface removal is not tracked as it may not be breaking
        // (the interface might not be used as a parameter type)
    }

    info!(
        total_changes = changes.len(),
        "Interface comparison complete"
    );
    changes
}

/// Compare properties between two versions of an interface.
fn compare_interface_properties(
    interface_name: &str,
    base: &InterfaceDefinition,
    head: &InterfaceDefinition,
    file_path: &str,
) -> Vec<BreakingChange> {
    let mut changes = Vec::new();

    let base_props: FxHashMap<&str, _> = base
        .properties
        .iter()
        .map(|p| (p.name.as_str(), p))
        .collect();
    let head_props: FxHashMap<&str, _> = head
        .properties
        .iter()
        .map(|p| (p.name.as_str(), p))
        .collect();

    // Check for removed properties (breaking for return types)
    for (prop_name, base_prop) in &base_props {
        if !head_props.contains_key(prop_name) && !base_prop.optional {
            changes.push(BreakingChange::TypeDefinitionPropertyRemoved {
                type_name: interface_name.to_string(),
                property_name: prop_name.to_string(),
                file_path: file_path.to_string(),
                package_name: None,
                location: head.span,
            });
        }
    }

    // Check for added required properties (breaking for parameter types)
    for (prop_name, head_prop) in &head_props {
        match base_props.get(prop_name) {
            None => {
                if !head_prop.optional {
                    changes.push(BreakingChange::TypeDefinitionPropertyAdded {
                        type_name: interface_name.to_string(),
                        property_name: prop_name.to_string(),
                        file_path: file_path.to_string(),
                        package_name: None,
                        location: head_prop.span,
                    });
                }
            }
            Some(base_prop) => {
                // Check for type changes
                // We use invariant comparison here since we don't know how the type is used
                if !types_equal(&base_prop.type_, &head_prop.type_) {
                    changes.push(BreakingChange::TypeDefinitionPropertyTypeChanged {
                        type_name: interface_name.to_string(),
                        property_name: prop_name.to_string(),
                        file_path: file_path.to_string(),
                        old_type: base_prop.type_.to_string(),
                        new_type: head_prop.type_.to_string(),
                        reason: "Property type changed".to_string(),
                        package_name: None,
                        location: head_prop.span,
                    });
                }

                // Check if optional property became required
                if base_prop.optional && !head_prop.optional {
                    changes.push(BreakingChange::TypeDefinitionPropertyAdded {
                        type_name: interface_name.to_string(),
                        property_name: prop_name.to_string(),
                        file_path: file_path.to_string(),
                        package_name: None,
                        location: head_prop.span,
                    });
                }
            }
        }
    }

    changes
}

/// Compare type aliases between two snapshots.
#[instrument(level = "info", skip(base_aliases, head_aliases), fields(base_count = base_aliases.len(), head_count = head_aliases.len()))]
pub fn compare_type_aliases(
    base_aliases: &[TypeAliasDefinition],
    head_aliases: &[TypeAliasDefinition],
    file_path: &str,
) -> Vec<BreakingChange> {
    let mut changes = Vec::new();

    let base_map: FxHashMap<&str, &TypeAliasDefinition> =
        base_aliases.iter().map(|t| (t.name.as_str(), t)).collect();
    let head_map: FxHashMap<&str, &TypeAliasDefinition> =
        head_aliases.iter().map(|t| (t.name.as_str(), t)).collect();

    for (name, base_alias) in &base_map {
        if let Some(head_alias) = head_map.get(name) {
            debug!(type_alias = %name, "Comparing type alias");
            changes.extend(compare_type_alias_definitions(
                name, base_alias, head_alias, file_path,
            ));
        }
    }

    info!(
        total_changes = changes.len(),
        "Type alias comparison complete"
    );
    changes
}

/// Compare two type alias definitions.
fn compare_type_alias_definitions(
    alias_name: &str,
    base: &TypeAliasDefinition,
    head: &TypeAliasDefinition,
    file_path: &str,
) -> Vec<BreakingChange> {
    let mut changes = Vec::new();

    // If the resolved types are objects, compare their properties
    match (&base.resolved_type, &head.resolved_type) {
        (ResolvedType::Object(base_obj), ResolvedType::Object(head_obj)) => {
            let base_props: FxHashMap<&str, _> = base_obj
                .properties
                .iter()
                .map(|p| (p.name.as_str(), p))
                .collect();
            let head_props: FxHashMap<&str, _> = head_obj
                .properties
                .iter()
                .map(|p| (p.name.as_str(), p))
                .collect();

            // Check for removed properties
            for (prop_name, base_prop) in &base_props {
                if !head_props.contains_key(prop_name) && !base_prop.optional {
                    changes.push(BreakingChange::TypeDefinitionPropertyRemoved {
                        type_name: alias_name.to_string(),
                        property_name: prop_name.to_string(),
                        file_path: file_path.to_string(),
                        package_name: None,
                        location: head.span,
                    });
                }
            }

            // Check for added required properties
            for (prop_name, head_prop) in &head_props {
                match base_props.get(prop_name) {
                    None => {
                        if !head_prop.optional {
                            changes.push(BreakingChange::TypeDefinitionPropertyAdded {
                                type_name: alias_name.to_string(),
                                property_name: prop_name.to_string(),
                                file_path: file_path.to_string(),
                                package_name: None,
                                location: head_prop.span,
                            });
                        }
                    }
                    Some(base_prop) => {
                        if !types_equal(&base_prop.type_, &head_prop.type_) {
                            changes.push(BreakingChange::TypeDefinitionPropertyTypeChanged {
                                type_name: alias_name.to_string(),
                                property_name: prop_name.to_string(),
                                file_path: file_path.to_string(),
                                old_type: base_prop.type_.to_string(),
                                new_type: head_prop.type_.to_string(),
                                reason: "Property type changed".to_string(),
                                package_name: None,
                                location: head_prop.span,
                            });
                        }

                        if base_prop.optional && !head_prop.optional {
                            changes.push(BreakingChange::TypeDefinitionPropertyAdded {
                                type_name: alias_name.to_string(),
                                property_name: prop_name.to_string(),
                                file_path: file_path.to_string(),
                                package_name: None,
                                location: head_prop.span,
                            });
                        }
                    }
                }
            }
        }
        // For non-object types, check if they're equal
        _ => {
            if !types_equal(&base.resolved_type, &head.resolved_type) {
                // Type alias changed fundamentally - this is a structural change
                // We could add a TypeAliasChanged breaking change here if needed
                trace!(
                    type_alias = %alias_name,
                    old = %base.resolved_type,
                    new = %head.resolved_type,
                    "Type alias resolved type changed"
                );
            }
        }
    }

    changes
}

/// Compare enums between two snapshots.
#[instrument(level = "info", skip(base_enums, head_enums), fields(base_count = base_enums.len(), head_count = head_enums.len()))]
pub fn compare_enums(
    base_enums: &[EnumDefinition],
    head_enums: &[EnumDefinition],
    file_path: &str,
) -> Vec<BreakingChange> {
    let mut changes = Vec::new();

    let base_map: FxHashMap<&str, &EnumDefinition> =
        base_enums.iter().map(|e| (e.name.as_str(), e)).collect();
    let head_map: FxHashMap<&str, &EnumDefinition> =
        head_enums.iter().map(|e| (e.name.as_str(), e)).collect();

    for (name, base_enum) in &base_map {
        if let Some(head_enum) = head_map.get(name) {
            debug!(enum_name = %name, "Comparing enum");
            changes.extend(compare_enum_members(name, base_enum, head_enum, file_path));
        }
    }

    info!(total_changes = changes.len(), "Enum comparison complete");
    changes
}

/// Compare members between two versions of an enum.
fn compare_enum_members(
    enum_name: &str,
    base: &EnumDefinition,
    head: &EnumDefinition,
    file_path: &str,
) -> Vec<BreakingChange> {
    let mut changes = Vec::new();

    let base_members: FxHashMap<&str, _> =
        base.members.iter().map(|m| (m.name.as_str(), m)).collect();
    let head_members: FxHashMap<&str, _> =
        head.members.iter().map(|m| (m.name.as_str(), m)).collect();

    // Check for removed members
    for member_name in base_members.keys() {
        if !head_members.contains_key(member_name) {
            changes.push(BreakingChange::EnumMemberRemoved {
                enum_name: enum_name.to_string(),
                member_name: member_name.to_string(),
                file_path: file_path.to_string(),
                package_name: None,
                location: head.span,
            });
        }
    }

    // Check for value changes
    for (member_name, base_member) in &base_members {
        if let Some(head_member) = head_members.get(member_name) {
            let values_differ = match (&base_member.value, &head_member.value) {
                (Some(base_val), Some(head_val)) => !types_equal(base_val, head_val),
                (None, Some(_)) | (Some(_), None) => true,
                (None, None) => false,
            };

            if values_differ {
                changes.push(BreakingChange::EnumMemberValueChanged {
                    enum_name: enum_name.to_string(),
                    member_name: member_name.to_string(),
                    file_path: file_path.to_string(),
                    old_value: base_member
                        .value
                        .as_ref()
                        .map(|v| v.to_string())
                        .unwrap_or_else(|| "(auto)".to_string()),
                    new_value: head_member
                        .value
                        .as_ref()
                        .map(|v| v.to_string())
                        .unwrap_or_else(|| "(auto)".to_string()),
                    package_name: None,
                    location: head_member.span,
                });
            }
        }
    }

    changes
}

/// Compare all type definitions between two snapshots.
/// This is the main entry point for type definition comparison.
pub fn compare_type_definitions(
    base_interfaces: &[InterfaceDefinition],
    head_interfaces: &[InterfaceDefinition],
    base_type_aliases: &[TypeAliasDefinition],
    head_type_aliases: &[TypeAliasDefinition],
    base_enums: &[EnumDefinition],
    head_enums: &[EnumDefinition],
    file_path: &str,
) -> Vec<BreakingChange> {
    let mut changes = Vec::new();

    changes.extend(compare_interfaces(
        base_interfaces,
        head_interfaces,
        file_path,
    ));
    changes.extend(compare_type_aliases(
        base_type_aliases,
        head_type_aliases,
        file_path,
    ));
    changes.extend(compare_enums(base_enums, head_enums, file_path));

    changes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_covariant_same_type() {
        let t = ResolvedType::String;
        assert!(check_covariant_compatibility(&t, &t).is_none());
    }

    #[test]
    fn test_covariant_widening_is_breaking() {
        let old = ResolvedType::String;
        let new = ResolvedType::Union(vec![ResolvedType::String, ResolvedType::Number]);
        assert!(check_covariant_compatibility(&old, &new).is_some());
    }

    #[test]
    fn test_covariant_narrowing_is_ok() {
        let old = ResolvedType::Union(vec![ResolvedType::String, ResolvedType::Number]);
        let new = ResolvedType::String;
        assert!(check_covariant_compatibility(&old, &new).is_none());
    }

    #[test]
    fn test_contravariant_same_type() {
        let t = ResolvedType::String;
        assert!(check_contravariant_compatibility(&t, &t).is_none());
    }

    #[test]
    fn test_contravariant_narrowing_is_breaking() {
        let old = ResolvedType::Union(vec![ResolvedType::String, ResolvedType::Number]);
        let new = ResolvedType::String;
        assert!(check_contravariant_compatibility(&old, &new).is_some());
    }

    #[test]
    fn test_contravariant_widening_is_ok() {
        let old = ResolvedType::String;
        let new = ResolvedType::Union(vec![ResolvedType::String, ResolvedType::Number]);
        assert!(check_contravariant_compatibility(&old, &new).is_none());
    }

    #[test]
    fn test_named_types_are_structurally_compared() {
        use crate::types::{ObjectProperty, ObjectType};

        // Create a Named type wrapping an Object
        let named_obj = ResolvedType::Named {
            name: "Task".to_string(),
            type_arguments: vec![],
            resolved: Box::new(ResolvedType::Object(Box::new(ObjectType {
                properties: vec![ObjectProperty {
                    name: "id".to_string(),
                    type_: ResolvedType::String,
                    optional: false,
                    readonly: false,
                    span: None,
                }],
                index_signature: None,
                call_signatures: vec![],
                construct_signatures: vec![],
            }))),
        };

        // Create the same Object directly (not wrapped)
        let plain_obj = ResolvedType::Object(Box::new(ObjectType {
            properties: vec![ObjectProperty {
                name: "id".to_string(),
                type_: ResolvedType::String,
                optional: false,
                readonly: false,
                span: None,
            }],
            index_signature: None,
            call_signatures: vec![],
            construct_signatures: vec![],
        }));

        // They should be equal structurally
        assert!(types_equal(&named_obj, &plain_obj));
    }

    #[test]
    fn test_named_type_property_removal_is_breaking() {
        use crate::types::{ObjectProperty, ObjectType};

        let old_type = ResolvedType::Named {
            name: "Task".to_string(),
            type_arguments: vec![],
            resolved: Box::new(ResolvedType::Object(Box::new(ObjectType {
                properties: vec![
                    ObjectProperty {
                        name: "id".to_string(),
                        type_: ResolvedType::String,
                        optional: false,
                        readonly: false,
                        span: None,
                    },
                    ObjectProperty {
                        name: "to_remove".to_string(),
                        type_: ResolvedType::Boolean,
                        optional: false,
                        readonly: false,
                        span: None,
                    },
                ],
                index_signature: None,
                call_signatures: vec![],
                construct_signatures: vec![],
            }))),
        };

        let new_type = ResolvedType::Named {
            name: "Task".to_string(),
            type_arguments: vec![],
            resolved: Box::new(ResolvedType::Object(Box::new(ObjectType {
                properties: vec![ObjectProperty {
                    name: "id".to_string(),
                    type_: ResolvedType::String,
                    optional: false,
                    readonly: false,
                    span: None,
                }],
                index_signature: None,
                call_signatures: vec![],
                construct_signatures: vec![],
            }))),
        };

        // For parameter types (contravariant): removing a property that was required
        // means the new type requires fewer properties, which is OK for parameters
        // But the types are NOT equal
        assert!(!types_equal(&old_type, &new_type));

        // However, if the caller was passing an object without 'to_remove',
        // that would have failed before. So removing it is actually widening.
        // The contravariant check should pass (widening is OK for params)
        assert!(check_contravariant_compatibility(&old_type, &new_type).is_none());
    }

    #[test]
    fn test_named_type_property_added_is_breaking_for_params() {
        use crate::types::{ObjectProperty, ObjectType};

        let old_type = ResolvedType::Named {
            name: "Task".to_string(),
            type_arguments: vec![],
            resolved: Box::new(ResolvedType::Object(Box::new(ObjectType {
                properties: vec![ObjectProperty {
                    name: "id".to_string(),
                    type_: ResolvedType::String,
                    optional: false,
                    readonly: false,
                    span: None,
                }],
                index_signature: None,
                call_signatures: vec![],
                construct_signatures: vec![],
            }))),
        };

        let new_type = ResolvedType::Named {
            name: "Task".to_string(),
            type_arguments: vec![],
            resolved: Box::new(ResolvedType::Object(Box::new(ObjectType {
                properties: vec![
                    ObjectProperty {
                        name: "id".to_string(),
                        type_: ResolvedType::String,
                        optional: false,
                        readonly: false,
                        span: None,
                    },
                    ObjectProperty {
                        name: "new_required".to_string(),
                        type_: ResolvedType::Boolean,
                        optional: false,
                        readonly: false,
                        span: None,
                    },
                ],
                index_signature: None,
                call_signatures: vec![],
                construct_signatures: vec![],
            }))),
        };

        // For parameter types (contravariant): adding a required property is breaking
        // because existing callers won't be providing it
        assert!(!types_equal(&old_type, &new_type));
        assert!(same_type_identity(&old_type, &new_type));
        let result = check_contravariant_compatibility(&old_type, &new_type);
        assert!(result.is_some());
        assert!(result.unwrap().contains("new_required"));
    }

    #[test]
    fn test_unwrap_named_deeply_nested() {
        use crate::types::{ObjectProperty, ObjectType};

        // Named wrapping Named wrapping Object
        let deeply_nested = ResolvedType::Named {
            name: "Outer".to_string(),
            type_arguments: vec![],
            resolved: Box::new(ResolvedType::Named {
                name: "Inner".to_string(),
                type_arguments: vec![],
                resolved: Box::new(ResolvedType::Object(Box::new(ObjectType {
                    properties: vec![ObjectProperty {
                        name: "value".to_string(),
                        type_: ResolvedType::Number,
                        optional: false,
                        readonly: false,
                        span: None,
                    }],
                    index_signature: None,
                    call_signatures: vec![],
                    construct_signatures: vec![],
                }))),
            }),
        };

        let plain_obj = ResolvedType::Object(Box::new(ObjectType {
            properties: vec![ObjectProperty {
                name: "value".to_string(),
                type_: ResolvedType::Number,
                optional: false,
                readonly: false,
                span: None,
            }],
            index_signature: None,
            call_signatures: vec![],
            construct_signatures: vec![],
        }));

        // Should unwrap all layers and compare structurally
        assert!(types_equal(&deeply_nested, &plain_obj));
    }

    #[test]
    fn test_template_literal_equal() {
        let a = ResolvedType::TemplateLiteral {
            quasis: vec!["".to_string(), " ".to_string(), "".to_string()],
            types: vec![
                ResolvedType::Union(vec![
                    ResolvedType::StringLiteral("alpha".to_string()),
                    ResolvedType::StringLiteral("beta".to_string()),
                ]),
                ResolvedType::String,
            ],
        };
        let b = ResolvedType::TemplateLiteral {
            quasis: vec!["".to_string(), " ".to_string(), "".to_string()],
            types: vec![
                ResolvedType::Union(vec![
                    ResolvedType::StringLiteral("alpha".to_string()),
                    ResolvedType::StringLiteral("beta".to_string()),
                ]),
                ResolvedType::String,
            ],
        };
        assert!(types_equal(&a, &b));
    }

    #[test]
    fn test_template_literal_not_equal_different_quasis() {
        let a = ResolvedType::TemplateLiteral {
            quasis: vec!["prefix-".to_string(), "".to_string()],
            types: vec![ResolvedType::String],
        };
        let b = ResolvedType::TemplateLiteral {
            quasis: vec!["other-".to_string(), "".to_string()],
            types: vec![ResolvedType::String],
        };
        assert!(!types_equal(&a, &b));
    }

    #[test]
    fn test_template_literal_not_equal_different_types() {
        let a = ResolvedType::TemplateLiteral {
            quasis: vec!["".to_string(), "".to_string()],
            types: vec![ResolvedType::String],
        };
        let b = ResolvedType::TemplateLiteral {
            quasis: vec!["".to_string(), "".to_string()],
            types: vec![ResolvedType::Number],
        };
        assert!(!types_equal(&a, &b));
    }

    #[test]
    fn test_conditional_equal() {
        let a = ResolvedType::Conditional {
            check_type: Box::new(ResolvedType::TypeReference {
                name: "T".to_string(),
                type_arguments: vec![],
            }),
            extends_type: Box::new(ResolvedType::String),
            true_type: Box::new(ResolvedType::Number),
            false_type: Box::new(ResolvedType::Boolean),
        };
        let b = ResolvedType::Conditional {
            check_type: Box::new(ResolvedType::TypeReference {
                name: "T".to_string(),
                type_arguments: vec![],
            }),
            extends_type: Box::new(ResolvedType::String),
            true_type: Box::new(ResolvedType::Number),
            false_type: Box::new(ResolvedType::Boolean),
        };
        assert!(types_equal(&a, &b));
    }

    #[test]
    fn test_conditional_not_equal() {
        let a = ResolvedType::Conditional {
            check_type: Box::new(ResolvedType::TypeReference {
                name: "T".to_string(),
                type_arguments: vec![],
            }),
            extends_type: Box::new(ResolvedType::String),
            true_type: Box::new(ResolvedType::Number),
            false_type: Box::new(ResolvedType::Boolean),
        };
        let b = ResolvedType::Conditional {
            check_type: Box::new(ResolvedType::TypeReference {
                name: "T".to_string(),
                type_arguments: vec![],
            }),
            extends_type: Box::new(ResolvedType::String),
            true_type: Box::new(ResolvedType::String), // Different true_type
            false_type: Box::new(ResolvedType::Boolean),
        };
        assert!(!types_equal(&a, &b));
    }

    #[test]
    fn test_mapped_equal() {
        let a = ResolvedType::Mapped {
            type_parameter: "K".to_string(),
            constraint: Box::new(ResolvedType::KeyOf(Box::new(ResolvedType::TypeReference {
                name: "T".to_string(),
                type_arguments: vec![],
            }))),
            template_type: Box::new(ResolvedType::Boolean),
            readonly: Some(true),
            optional: Some(false),
        };
        let b = ResolvedType::Mapped {
            type_parameter: "K".to_string(),
            constraint: Box::new(ResolvedType::KeyOf(Box::new(ResolvedType::TypeReference {
                name: "T".to_string(),
                type_arguments: vec![],
            }))),
            template_type: Box::new(ResolvedType::Boolean),
            readonly: Some(true),
            optional: Some(false),
        };
        assert!(types_equal(&a, &b));
    }

    #[test]
    fn test_mapped_not_equal_different_readonly() {
        let a = ResolvedType::Mapped {
            type_parameter: "K".to_string(),
            constraint: Box::new(ResolvedType::String),
            template_type: Box::new(ResolvedType::Boolean),
            readonly: Some(true),
            optional: None,
        };
        let b = ResolvedType::Mapped {
            type_parameter: "K".to_string(),
            constraint: Box::new(ResolvedType::String),
            template_type: Box::new(ResolvedType::Boolean),
            readonly: Some(false), // Different
            optional: None,
        };
        assert!(!types_equal(&a, &b));
    }

    #[test]
    fn test_index_access_equal() {
        let a = ResolvedType::IndexAccess {
            object_type: Box::new(ResolvedType::TypeReference {
                name: "T".to_string(),
                type_arguments: vec![],
            }),
            index_type: Box::new(ResolvedType::StringLiteral("foo".to_string())),
        };
        let b = ResolvedType::IndexAccess {
            object_type: Box::new(ResolvedType::TypeReference {
                name: "T".to_string(),
                type_arguments: vec![],
            }),
            index_type: Box::new(ResolvedType::StringLiteral("foo".to_string())),
        };
        assert!(types_equal(&a, &b));
    }

    #[test]
    fn test_index_access_not_equal() {
        let a = ResolvedType::IndexAccess {
            object_type: Box::new(ResolvedType::TypeReference {
                name: "T".to_string(),
                type_arguments: vec![],
            }),
            index_type: Box::new(ResolvedType::StringLiteral("foo".to_string())),
        };
        let b = ResolvedType::IndexAccess {
            object_type: Box::new(ResolvedType::TypeReference {
                name: "T".to_string(),
                type_arguments: vec![],
            }),
            index_type: Box::new(ResolvedType::StringLiteral("bar".to_string())), // Different
        };
        assert!(!types_equal(&a, &b));
    }

    #[test]
    fn test_keyof_equal() {
        let a = ResolvedType::KeyOf(Box::new(ResolvedType::TypeReference {
            name: "User".to_string(),
            type_arguments: vec![],
        }));
        let b = ResolvedType::KeyOf(Box::new(ResolvedType::TypeReference {
            name: "User".to_string(),
            type_arguments: vec![],
        }));
        assert!(types_equal(&a, &b));
    }

    #[test]
    fn test_keyof_not_equal() {
        let a = ResolvedType::KeyOf(Box::new(ResolvedType::TypeReference {
            name: "User".to_string(),
            type_arguments: vec![],
        }));
        let b = ResolvedType::KeyOf(Box::new(ResolvedType::TypeReference {
            name: "Order".to_string(), // Different
            type_arguments: vec![],
        }));
        assert!(!types_equal(&a, &b));
    }

    #[test]
    fn test_typeof_equal() {
        let a = ResolvedType::TypeOf("myVariable".to_string());
        let b = ResolvedType::TypeOf("myVariable".to_string());
        assert!(types_equal(&a, &b));
    }

    #[test]
    fn test_typeof_not_equal() {
        let a = ResolvedType::TypeOf("myVariable".to_string());
        let b = ResolvedType::TypeOf("otherVariable".to_string());
        assert!(!types_equal(&a, &b));
    }

    #[test]
    fn test_infer_equal() {
        let a = ResolvedType::Infer("R".to_string());
        let b = ResolvedType::Infer("R".to_string());
        assert!(types_equal(&a, &b));
    }

    #[test]
    fn test_infer_not_equal() {
        let a = ResolvedType::Infer("R".to_string());
        let b = ResolvedType::Infer("U".to_string());
        assert!(!types_equal(&a, &b));
    }

    // =========================================================================
    // Named vs TypeReference cross-variant tests
    //
    // These reproduce the CI false-positive bug where the base side has
    // node_modules (types resolve to Named) but the head doesn't (types stay
    // as TypeReference), causing spurious breaking changes.
    // =========================================================================

    #[test]
    fn test_named_vs_type_reference_same_name_are_equal() {
        // Base side: resolved through node_modules
        let named = ResolvedType::Named {
            name: "TaskStatus".to_string(),
            type_arguments: vec![],
            resolved: Box::new(ResolvedType::Union(vec![
                ResolvedType::StringLiteral("running".to_string()),
                ResolvedType::StringLiteral("complete".to_string()),
                ResolvedType::StringLiteral("errored".to_string()),
            ])),
        };
        // Head side: unresolved (no node_modules)
        let type_ref = ResolvedType::TypeReference {
            name: "TaskStatus".to_string(),
            type_arguments: vec![],
        };

        assert!(
            types_equal(&named, &type_ref),
            "Named and TypeReference with same name should be equal"
        );
        // Also test the reverse direction
        assert!(
            types_equal(&type_ref, &named),
            "TypeReference and Named with same name should be equal (reversed)"
        );
    }

    #[test]
    fn test_named_vs_type_reference_different_name_not_equal() {
        let named = ResolvedType::Named {
            name: "TaskStatus".to_string(),
            type_arguments: vec![],
            resolved: Box::new(ResolvedType::String),
        };
        let type_ref = ResolvedType::TypeReference {
            name: "ProjectSettings".to_string(),
            type_arguments: vec![],
        };

        assert!(
            !types_equal(&named, &type_ref),
            "Named and TypeReference with different names should NOT be equal"
        );
    }

    #[test]
    fn test_named_vs_type_reference_with_matching_type_args() {
        // Generic type: Record<string, number> - resolved vs unresolved
        let named = ResolvedType::Named {
            name: "Record".to_string(),
            type_arguments: vec![ResolvedType::String, ResolvedType::Number],
            resolved: Box::new(ResolvedType::Object(Box::new(ObjectType {
                properties: vec![],
                index_signature: Some(Box::new(crate::types::IndexSignature {
                    key_type: Box::new(ResolvedType::String),
                    value_type: Box::new(ResolvedType::Number),
                    readonly: false,
                })),
                call_signatures: vec![],
                construct_signatures: vec![],
            }))),
        };
        let type_ref = ResolvedType::TypeReference {
            name: "Record".to_string(),
            type_arguments: vec![ResolvedType::String, ResolvedType::Number],
        };

        assert!(
            types_equal(&named, &type_ref),
            "Named and TypeReference with same name and type args should be equal"
        );
    }

    #[test]
    fn test_named_vs_type_reference_with_different_type_args() {
        let named = ResolvedType::Named {
            name: "Record".to_string(),
            type_arguments: vec![ResolvedType::String, ResolvedType::Number],
            resolved: Box::new(ResolvedType::Object(Box::new(ObjectType {
                properties: vec![],
                index_signature: None,
                call_signatures: vec![],
                construct_signatures: vec![],
            }))),
        };
        let type_ref = ResolvedType::TypeReference {
            name: "Record".to_string(),
            type_arguments: vec![ResolvedType::String, ResolvedType::String], // Different
        };

        assert!(
            !types_equal(&named, &type_ref),
            "Named and TypeReference with different type args should NOT be equal"
        );
    }

    #[test]
    fn test_named_vs_type_reference_nested_in_promise() {
        // Promise<TaskStatus> - one side resolved, other not
        // This is the exact pattern from the CI failure
        let base = ResolvedType::Promise(Box::new(ResolvedType::Named {
            name: "TaskStatus".to_string(),
            type_arguments: vec![],
            resolved: Box::new(ResolvedType::Union(vec![
                ResolvedType::StringLiteral("running".to_string()),
                ResolvedType::StringLiteral("complete".to_string()),
            ])),
        }));
        let head = ResolvedType::Promise(Box::new(ResolvedType::TypeReference {
            name: "TaskStatus".to_string(),
            type_arguments: vec![],
        }));

        assert!(
            types_equal(&base, &head),
            "Promise<Named> and Promise<TypeReference> with same name should be equal"
        );
    }

    #[test]
    fn test_named_vs_type_reference_nested_in_union() {
        let base = ResolvedType::Union(vec![
            ResolvedType::Named {
                name: "TaskInfo".to_string(),
                type_arguments: vec![],
                resolved: Box::new(ResolvedType::Object(Box::new(ObjectType {
                    properties: vec![ObjectProperty {
                        name: "id".to_string(),
                        type_: ResolvedType::String,
                        optional: false,
                        readonly: false,
                        span: None,
                    }],
                    index_signature: None,
                    call_signatures: vec![],
                    construct_signatures: vec![],
                }))),
            },
            ResolvedType::Undefined,
        ]);
        let head = ResolvedType::Union(vec![
            ResolvedType::TypeReference {
                name: "TaskInfo".to_string(),
                type_arguments: vec![],
            },
            ResolvedType::Undefined,
        ]);

        assert!(
            types_equal(&base, &head),
            "Union with Named member should equal Union with TypeReference of same name"
        );
    }

    #[test]
    fn test_named_vs_type_reference_in_array() {
        let base = ResolvedType::Array(Box::new(ResolvedType::Named {
            name: "Task".to_string(),
            type_arguments: vec![],
            resolved: Box::new(ResolvedType::Object(Box::new(ObjectType {
                properties: vec![ObjectProperty {
                    name: "id".to_string(),
                    type_: ResolvedType::String,
                    optional: false,
                    readonly: false,
                    span: None,
                }],
                index_signature: None,
                call_signatures: vec![],
                construct_signatures: vec![],
            }))),
        }));
        let head = ResolvedType::Array(Box::new(ResolvedType::TypeReference {
            name: "Task".to_string(),
            type_arguments: vec![],
        }));

        assert!(
            types_equal(&base, &head),
            "Array<Named> and Array<TypeReference> with same name should be equal"
        );
    }

    // =========================================================================
    // Covariant/Contravariant compatibility with Named vs TypeReference
    // =========================================================================

    #[test]
    fn test_covariant_named_vs_type_reference_is_compatible() {
        // Return type: Named on base, TypeReference on head - should be compatible
        let base_return = ResolvedType::Named {
            name: "ProjectSettings".to_string(),
            type_arguments: vec![],
            resolved: Box::new(ResolvedType::Object(Box::new(ObjectType {
                properties: vec![
                    ObjectProperty {
                        name: "display_name".to_string(),
                        type_: ResolvedType::String,
                        optional: false,
                        readonly: false,
                        span: None,
                    },
                    ObjectProperty {
                        name: "owner_id".to_string(),
                        type_: ResolvedType::Number,
                        optional: false,
                        readonly: false,
                        span: None,
                    },
                ],
                index_signature: None,
                call_signatures: vec![],
                construct_signatures: vec![],
            }))),
        };
        let head_return = ResolvedType::TypeReference {
            name: "ProjectSettings".to_string(),
            type_arguments: vec![],
        };

        assert!(
            check_covariant_compatibility(&base_return, &head_return).is_none(),
            "Named return type vs TypeReference with same name should be covariant-compatible"
        );
        // Also test reverse
        assert!(
            check_covariant_compatibility(&head_return, &base_return).is_none(),
            "TypeReference return type vs Named with same name should be covariant-compatible"
        );
    }

    #[test]
    fn test_contravariant_named_vs_type_reference_is_compatible() {
        // Parameter type: Named on base, TypeReference on head - should be compatible
        let base_param = ResolvedType::Named {
            name: "TaskStatus".to_string(),
            type_arguments: vec![],
            resolved: Box::new(ResolvedType::Union(vec![
                ResolvedType::StringLiteral("running".to_string()),
                ResolvedType::StringLiteral("complete".to_string()),
            ])),
        };
        let head_param = ResolvedType::TypeReference {
            name: "TaskStatus".to_string(),
            type_arguments: vec![],
        };

        assert!(
            check_contravariant_compatibility(&base_param, &head_param).is_none(),
            "Named param type vs TypeReference with same name should be contravariant-compatible"
        );
        // Also test reverse
        assert!(
            check_contravariant_compatibility(&head_param, &base_param).is_none(),
            "TypeReference param type vs Named with same name should be contravariant-compatible"
        );
    }

    #[test]
    fn test_covariant_promise_named_vs_type_reference_no_false_positive() {
        // Base: Promise(Union([Named { name: "ProjectSettings", resolved: Object(...) }, Undefined]))
        // Head: Promise(Union([TypeReference { name: "ProjectSettings" }, Undefined]))
        let base = ResolvedType::Promise(Box::new(ResolvedType::Union(vec![
            ResolvedType::Named {
                name: "ProjectSettings".to_string(),
                type_arguments: vec![],
                resolved: Box::new(ResolvedType::Object(Box::new(ObjectType {
                    properties: vec![ObjectProperty {
                        name: "display_name".to_string(),
                        type_: ResolvedType::String,
                        optional: false,
                        readonly: false,
                        span: None,
                    }],
                    index_signature: None,
                    call_signatures: vec![],
                    construct_signatures: vec![],
                }))),
            },
            ResolvedType::Undefined,
        ])));
        let head = ResolvedType::Promise(Box::new(ResolvedType::Union(vec![
            ResolvedType::TypeReference {
                name: "ProjectSettings".to_string(),
                type_arguments: vec![],
            },
            ResolvedType::Undefined,
        ])));

        assert!(
            check_covariant_compatibility(&base, &head).is_none(),
            "Promise<Named | undefined> vs Promise<TypeReference | undefined> should NOT be a breaking change"
        );
    }

    #[test]
    fn test_method_comparison_named_vs_type_reference_no_false_positives() {
        // Full end-to-end: compare two class versions where types differ only in resolution depth
        // This is the exact CI failure scenario
        let base_class = ClassDefinition {
            name: "Project".to_string(),
            file_path: "src/index.ts".to_string(),
            extends: ClassKind::DurableObject,
            extends_name: "DurableObject".to_string(),
            methods: vec![
                MethodSignature {
                    name: "getSettings".to_string(),
                    is_static: false,
                    is_async: true,
                    type_parameters: vec![],
                    overloads: vec![],
                    implementation: Some(FunctionSignature {
                        type_parameters: vec![],
                        parameters: vec![],
                        return_type: Some(Box::new(ResolvedType::Promise(Box::new(
                            ResolvedType::Union(vec![
                                ResolvedType::Named {
                                    name: "ProjectSettings".to_string(),
                                    type_arguments: vec![],
                                    resolved: Box::new(ResolvedType::Object(Box::new(
                                        ObjectType {
                                            properties: vec![ObjectProperty {
                                                name: "display_name".to_string(),
                                                type_: ResolvedType::String,
                                                optional: false,
                                                readonly: false,
                                                span: None,
                                            }],
                                            index_signature: None,
                                            call_signatures: vec![],
                                            construct_signatures: vec![],
                                        },
                                    ))),
                                },
                                ResolvedType::Undefined,
                            ]),
                        )))),
                        span: None,
                    }),
                    span: None,
                },
                MethodSignature {
                    name: "setStatus".to_string(),
                    is_static: false,
                    is_async: false,
                    type_parameters: vec![],
                    overloads: vec![],
                    implementation: Some(FunctionSignature {
                        type_parameters: vec![],
                        parameters: vec![Parameter {
                            name: "status".to_string(),
                            type_: Some(ResolvedType::Named {
                                name: "TaskStatus".to_string(),
                                type_arguments: vec![],
                                resolved: Box::new(ResolvedType::Union(vec![
                                    ResolvedType::StringLiteral("running".to_string()),
                                    ResolvedType::StringLiteral("complete".to_string()),
                                ])),
                            }),
                            optional: false,
                            rest: false,
                            span: None,
                        }],
                        return_type: Some(Box::new(ResolvedType::Void)),
                        span: None,
                    }),
                    span: None,
                },
            ],
            span: None,
        };

        // Head: same class but types are unresolved TypeReferences (no node_modules)
        let head_class = ClassDefinition {
            name: "Project".to_string(),
            file_path: "src/index.ts".to_string(),
            extends: ClassKind::DurableObject,
            extends_name: "DurableObject".to_string(),
            methods: vec![
                MethodSignature {
                    name: "getSettings".to_string(),
                    is_static: false,
                    is_async: true,
                    type_parameters: vec![],
                    overloads: vec![],
                    implementation: Some(FunctionSignature {
                        type_parameters: vec![],
                        parameters: vec![],
                        return_type: Some(Box::new(ResolvedType::Promise(Box::new(
                            ResolvedType::Union(vec![
                                ResolvedType::TypeReference {
                                    name: "ProjectSettings".to_string(),
                                    type_arguments: vec![],
                                },
                                ResolvedType::Undefined,
                            ]),
                        )))),
                        span: None,
                    }),
                    span: None,
                },
                MethodSignature {
                    name: "setStatus".to_string(),
                    is_static: false,
                    is_async: false,
                    type_parameters: vec![],
                    overloads: vec![],
                    implementation: Some(FunctionSignature {
                        type_parameters: vec![],
                        parameters: vec![Parameter {
                            name: "status".to_string(),
                            type_: Some(ResolvedType::TypeReference {
                                name: "TaskStatus".to_string(),
                                type_arguments: vec![],
                            }),
                            optional: false,
                            rest: false,
                            span: None,
                        }],
                        return_type: Some(Box::new(ResolvedType::Void)),
                        span: None,
                    }),
                    span: None,
                },
            ],
            span: None,
        };

        let changes = compare_classes(&[base_class], &[head_class]);
        assert!(
            changes.is_empty(),
            "Identical classes with Named vs TypeReference should produce NO breaking changes, but got: {:?}",
            changes
        );
    }
}
