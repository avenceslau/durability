//! Output formatting for human and JSON formats.

use crate::types::{
    BreakingChange, ComparisonResult, ComparisonSummary, ForwardsBreakingChange,
    ForwardsCompatImpact, MonorepoResult, MonorepoSummary, PackageResult, RpcCallSite,
    ServiceBindingImpact, StubSource,
};
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::BTreeMap;
use std::io::Write;

/// Output format enum.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputFormat {
    Human,
    Json,
}

impl std::str::FromStr for OutputFormat {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.to_lowercase().as_str() {
            "human" => Ok(OutputFormat::Human),
            "json" => Ok(OutputFormat::Json),
            _ => Err(format!("Unknown format: {}. Use 'human' or 'json'", s)),
        }
    }
}

/// Report breaking changes to the given writer.
pub fn report<W: Write>(
    writer: &mut W,
    changes: &[BreakingChange],
    classes_checked: usize,
    format: OutputFormat,
) -> std::io::Result<()> {
    match format {
        OutputFormat::Human => report_human(writer, changes, classes_checked),
        OutputFormat::Json => report_json(writer, changes, classes_checked),
    }
}

/// Report breaking changes and forwards compat impacts to the given writer.
///
/// This is an extended version of `report` that also includes forwards
/// compatibility issues.
pub fn report_with_forwards_compat<W: Write>(
    writer: &mut W,
    changes: &[BreakingChange],
    forwards_compat_impacts: &[ForwardsCompatImpact],
    classes_checked: usize,
    format: OutputFormat,
) -> std::io::Result<()> {
    match format {
        OutputFormat::Human => report_human_with_forwards_compat(
            writer,
            changes,
            forwards_compat_impacts,
            classes_checked,
        ),
        OutputFormat::Json => report_json_with_forwards_compat(
            writer,
            changes,
            forwards_compat_impacts,
            classes_checked,
        ),
    }
}

/// Report in human-readable format with forwards compat.
fn report_human_with_forwards_compat<W: Write>(
    writer: &mut W,
    changes: &[BreakingChange],
    forwards_compat_impacts: &[ForwardsCompatImpact],
    classes_checked: usize,
) -> std::io::Result<()> {
    let has_breaking_changes = !changes.is_empty();
    let has_forwards_compat = !forwards_compat_impacts.is_empty();

    if !has_breaking_changes && !has_forwards_compat {
        writeln!(writer, "No breaking changes detected")?;
        writeln!(writer)?;
        writeln!(writer, "{} classes checked", classes_checked)?;
        return Ok(());
    }

    // Report breaking changes
    if has_breaking_changes {
        writeln!(writer, "Breaking Changes Detected")?;
        writeln!(writer)?;

        write_breaking_changes_by_class(writer, changes)?;
    }

    // Report forwards compatibility issues
    if has_forwards_compat {
        if has_breaking_changes {
            writeln!(writer)?;
        }
        writeln!(writer, "Forwards Compatibility Issues")?;
        writeln!(writer)?;
        writeln!(
            writer,
            "The base version may not support these methods or signatures."
        )?;
        writeln!(
            writer,
            "During gradual rollout, new callers may fail when hitting old service instances."
        )?;
        writeln!(writer)?;

        // Group by class
        let mut by_class: FxHashMap<&str, Vec<&ForwardsCompatImpact>> = FxHashMap::default();
        for impact in forwards_compat_impacts {
            by_class
                .entry(impact.breaking_change.class_name())
                .or_default()
                .push(impact);
        }

        let mut class_keys: Vec<_> = by_class.keys().collect();
        class_keys.sort();

        let mut calls = CallSites::default();
        for class_name in class_keys {
            let impacts = &by_class[class_name];
            writeln!(writer, "{}:", class_name)?;

            for impact in impacts {
                if impact.affected_call_sites.is_empty() {
                    format_forwards_compat_impact_simple(writer, impact)?;
                } else {
                    let exact = calls.group(
                        &impact.caller_package,
                        impact.environment.as_deref(),
                        &impact.affected_call_sites,
                    );
                    format_forwards_compat_impact(writer, impact, &exact)?;
                }
            }

            writeln!(writer)?;
        }
        calls.format_ambiguous(writer)?;
    }

    // Summary
    let forwards_count = forwards_compat_impacts.len();
    let forwards_label = if forwards_count == 1 {
        "issue"
    } else {
        "issues"
    };
    writeln!(
        writer,
        "{} classes checked, {} breaking changes, {} forwards compat {}",
        classes_checked,
        changes.len(),
        forwards_count,
        forwards_label
    )?;

    Ok(())
}

/// Format a forwards compat impact simply (without the cross-package context).
fn format_forwards_compat_impact_simple<W: Write>(
    writer: &mut W,
    impact: &ForwardsCompatImpact,
) -> std::io::Result<()> {
    let change = &impact.breaking_change;
    match change {
        ForwardsBreakingChange::SignatureMismatch {
            class_name,
            method_name,
            changes,
        } => {
            writeln!(
                writer,
                "  ! Deployed {class_name}.{method_name}() may not satisfy the new contract"
            )?;
            for change in changes {
                format_change(writer, change)?;
            }
        }
        ForwardsBreakingChange::MethodNotInBase {
            method_name,
            class_name,
        } => {
            writeln!(
                writer,
                "  + {}.{}() is new in HEAD",
                class_name, method_name
            )?;
        }
    }
    Ok(())
}

/// Report with forwards compat in JSON format.
fn report_json_with_forwards_compat<W: Write>(
    writer: &mut W,
    changes: &[BreakingChange],
    forwards_compat_impacts: &[ForwardsCompatImpact],
    classes_checked: usize,
) -> std::io::Result<()> {
    #[derive(serde::Serialize)]
    struct JsonReport<'a> {
        breaking_changes: &'a [BreakingChange],
        forwards_compat_impacts: &'a [ForwardsCompatImpact],
        summary: JsonSummary,
    }

    #[derive(serde::Serialize)]
    struct JsonSummary {
        classes_checked: usize,
        breaking_changes_count: usize,
        forwards_compat_impacts_count: usize,
    }

    let report = JsonReport {
        breaking_changes: changes,
        forwards_compat_impacts,
        summary: JsonSummary {
            classes_checked,
            breaking_changes_count: changes.len(),
            forwards_compat_impacts_count: forwards_compat_impacts.len(),
        },
    };

    let json = serde_json::to_string_pretty(&report)
        .map_err(|e| std::io::Error::other(format!("JSON serialization error: {}", e)))?;

    writeln!(writer, "{}", json)
}

/// Write breaking changes grouped by class to the given writer.
/// Returns true if any changes were written.
fn write_breaking_changes_by_class<W: Write>(
    writer: &mut W,
    changes: &[BreakingChange],
) -> std::io::Result<bool> {
    if changes.is_empty() {
        return Ok(false);
    }

    // Group changes by class
    let mut by_class: FxHashMap<(&str, &str), Vec<&BreakingChange>> = FxHashMap::default();
    for change in changes {
        by_class
            .entry((change.class_name(), change.file_path()))
            .or_default()
            .push(change);
    }

    // Sort by class name for consistent output
    let mut class_keys: Vec<_> = by_class.keys().collect();
    class_keys.sort();

    for (class_name, file_path) in class_keys {
        let class_changes = &by_class[&(*class_name, *file_path)];
        writeln!(writer, "{} ({})", class_name, file_path)?;

        for change in class_changes {
            format_change(writer, change)?;
        }

        writeln!(writer)?;
    }

    Ok(true)
}

/// Report in human-readable format.
fn report_human<W: Write>(
    writer: &mut W,
    changes: &[BreakingChange],
    classes_checked: usize,
) -> std::io::Result<()> {
    if changes.is_empty() {
        writeln!(writer, "No breaking changes detected")?;
        writeln!(writer)?;
        writeln!(writer, "{} classes checked", classes_checked)?;
        return Ok(());
    }

    writeln!(writer, "Breaking Changes Detected")?;
    writeln!(writer)?;

    write_breaking_changes_by_class(writer, changes)?;

    writeln!(
        writer,
        "{} classes checked, {} breaking changes found",
        classes_checked,
        changes.len()
    )?;

    Ok(())
}

fn format_change<W: Write>(writer: &mut W, change: &BreakingChange) -> std::io::Result<()> {
    match change {
        BreakingChange::ClassRemoved { class_name, .. } => {
            writeln!(writer, "  X RPC class '{class_name}' removed")?;
        }
        BreakingChange::MethodRemoved { method_name, .. } => {
            writeln!(writer, "  X Method '{}' removed", method_name)?;
            writeln!(writer, "    Callers of this method will fail")?;
        }
        BreakingChange::OverloadRemoved {
            method_name,
            signature,
            ..
        } => {
            writeln!(writer, "  X Method '{}' overload removed", method_name)?;
            writeln!(writer, "    - Removed: {}", signature)?;
            writeln!(writer, "    Callers using this signature will fail")?;
        }
        BreakingChange::ParameterAdded {
            method_name,
            param_name,
            param_index,
            ..
        } => {
            writeln!(
                writer,
                "  X Method '{}' required parameter '{}' added at position {}",
                method_name, param_name, param_index
            )?;
            writeln!(writer, "    Callers not providing this parameter will fail")?;
        }
        BreakingChange::ParameterRemoved {
            method_name,
            param_name,
            param_index,
            ..
        } => {
            writeln!(
                writer,
                "  X Method '{}' parameter '{}' removed from position {}",
                method_name, param_name, param_index
            )?;
            writeln!(writer, "    Callers providing this parameter may fail")?;
        }
        BreakingChange::ParameterTypeChanged {
            method_name,
            param_name,
            old_type,
            new_type,
            reason,
            ..
        } => {
            writeln!(
                writer,
                "  X Method '{}' parameter '{}' type changed",
                method_name, param_name
            )?;
            if old_type != new_type {
                writeln!(writer, "    - Was: {}", old_type)?;
                writeln!(writer, "    - Now: {}", new_type)?;
            }
            writeln!(writer, "    {}", reason)?;
        }
        BreakingChange::ReturnTypeChanged {
            method_name,
            old_type,
            new_type,
            reason,
            ..
        } => {
            writeln!(writer, "  X Method '{}' return type changed", method_name)?;
            // Only show Was/Now if the type names actually differ
            // (when they're the same, the structural change is explained in reason)
            if old_type != new_type {
                writeln!(writer, "    - Was: {}", old_type)?;
                writeln!(writer, "    - Now: {}", new_type)?;
            }
            writeln!(writer, "    {}", reason)?;
        }
        BreakingChange::TypeParameterConstraintChanged {
            method_name,
            type_param_name,
            old_constraint,
            new_constraint,
            ..
        } => {
            writeln!(
                writer,
                "  X Method '{}' type parameter '{}' constraint changed",
                method_name, type_param_name
            )?;
            writeln!(
                writer,
                "    - Was: {}",
                old_constraint.as_deref().unwrap_or("(none)")
            )?;
            writeln!(
                writer,
                "    - Now: {}",
                new_constraint.as_deref().unwrap_or("(none)")
            )?;
            writeln!(
                writer,
                "    Type arguments that satisfied old constraint may not satisfy new constraint"
            )?;
        }
        BreakingChange::MethodBecamePrivate { method_name, .. } => {
            writeln!(
                writer,
                "  X Method '{}' became private or protected",
                method_name
            )?;
            writeln!(
                writer,
                "    External callers can no longer access this method"
            )?;
        }
        BreakingChange::ParameterBecameRequired {
            method_name,
            param_name,
            param_index,
            ..
        } => {
            writeln!(
                writer,
                "  X Method '{}' parameter '{}' at position {} became required",
                method_name, param_name, param_index
            )?;
            writeln!(writer, "    Callers not providing this parameter will fail")?;
        }
        BreakingChange::TypeDefinitionPropertyAdded {
            type_name,
            property_name,
            ..
        } => {
            writeln!(
                writer,
                "  X Type '{}' added required property '{}'",
                type_name, property_name
            )?;
            writeln!(
                writer,
                "    Callers passing this type as a parameter must provide the new property"
            )?;
        }
        BreakingChange::TypeDefinitionPropertyRemoved {
            type_name,
            property_name,
            ..
        } => {
            writeln!(
                writer,
                "  X Type '{}' removed property '{}'",
                type_name, property_name
            )?;
            writeln!(
                writer,
                "    Callers expecting this property in return values will fail"
            )?;
        }
        BreakingChange::TypeDefinitionPropertyTypeChanged {
            type_name,
            property_name,
            old_type,
            new_type,
            reason,
            ..
        } => {
            writeln!(
                writer,
                "  X Type '{}' property '{}' type changed",
                type_name, property_name
            )?;
            if old_type != new_type {
                writeln!(writer, "    - Was: {}", old_type)?;
                writeln!(writer, "    - Now: {}", new_type)?;
            }
            writeln!(writer, "    {}", reason)?;
        }
        BreakingChange::EnumMemberRemoved {
            enum_name,
            member_name,
            ..
        } => {
            writeln!(
                writer,
                "  X Enum '{}' member '{}' removed",
                enum_name, member_name
            )?;
            writeln!(writer, "    Code referencing this member will fail")?;
        }
        BreakingChange::EnumMemberValueChanged {
            enum_name,
            member_name,
            old_value,
            new_value,
            ..
        } => {
            writeln!(
                writer,
                "  X Enum '{}' member '{}' value changed",
                enum_name, member_name
            )?;
            writeln!(writer, "    - Was: {}", old_value)?;
            writeln!(writer, "    - Now: {}", new_value)?;
            writeln!(
                writer,
                "    Code depending on specific enum values may break"
            )?;
        }
    }
    Ok(())
}

/// Report in JSON format.
fn report_json<W: Write>(
    writer: &mut W,
    changes: &[BreakingChange],
    classes_checked: usize,
) -> std::io::Result<()> {
    let result = ComparisonResult {
        breaking_changes: changes.to_vec(),
        summary: ComparisonSummary {
            classes_checked,
            breaking_changes_count: changes.len(),
        },
    };

    let json = serde_json::to_string_pretty(&result)
        .map_err(|e| std::io::Error::other(format!("JSON serialization error: {}", e)))?;

    writeln!(writer, "{}", json)
}

// Monorepo reporting functions

/// Report monorepo analysis results to the given writer.
pub fn report_monorepo<W: Write>(
    writer: &mut W,
    result: &MonorepoResult,
    format: OutputFormat,
) -> std::io::Result<()> {
    match format {
        OutputFormat::Human => report_monorepo_human(writer, result),
        OutputFormat::Json => report_monorepo_json(writer, result),
    }
}

/// Report monorepo results in human-readable format.
fn report_monorepo_human<W: Write>(writer: &mut W, result: &MonorepoResult) -> std::io::Result<()> {
    // Header
    if let Some(env) = &result.summary.environment {
        writeln!(writer, "Analyzing environment: {}", env)?;
    }
    writeln!(writer, "Found {} worker packages", result.packages.len())?;
    writeln!(writer)?;

    let incomplete = result
        .coverage
        .as_ref()
        .filter(|coverage| coverage.incomplete);
    if let Some(coverage) = incomplete {
        writeln!(writer, "=== Incomplete call site coverage ===")?;
        for site in &coverage.unresolved_callers {
            writeln!(writer, "  {}", site.diagnostic())?;
        }
        writeln!(writer)?;
    }

    // Check if any breaking changes
    let total_changes: usize = result
        .packages
        .iter()
        .map(|p| p.breaking_changes.len())
        .sum();

    if total_changes == 0
        && result.service_binding_impacts.is_empty()
        && result.forwards_compat_impacts.is_empty()
    {
        if incomplete.is_some() {
            return Ok(());
        }
        writeln!(writer, "No breaking changes detected")?;
        writeln!(writer)?;
        writeln!(
            writer,
            "{} packages analyzed",
            result.summary.packages_analyzed
        )?;
        return Ok(());
    }

    // Report by package
    for pkg_result in &result.packages {
        if pkg_result.breaking_changes.is_empty() {
            continue;
        }

        writeln!(
            writer,
            "=== {} ({}) ===",
            pkg_result.package_name, pkg_result.package_path
        )?;
        writeln!(writer)?;

        // Group changes by class
        let mut by_class: FxHashMap<(&str, &str), Vec<&BreakingChange>> = FxHashMap::default();
        for change in &pkg_result.breaking_changes {
            by_class
                .entry((change.class_name(), change.file_path()))
                .or_default()
                .push(change);
        }

        let mut class_keys: Vec<_> = by_class.keys().collect();
        class_keys.sort();

        for (class_name, file_path) in class_keys {
            let class_changes = &by_class[&(*class_name, *file_path)];
            writeln!(writer, "{} ({})", class_name, file_path)?;

            for change in class_changes {
                format_change(writer, change)?;
            }
            writeln!(writer)?;
        }
    }

    let mut service_calls = CallSites::default();
    if !result.service_binding_impacts.is_empty() {
        writeln!(writer, "=== Service Binding Impacts ===")?;
        writeln!(writer)?;

        // Group by caller -> callee
        // Group by (caller, callee, binding, environment)
        let mut by_binding: FxHashMap<
            (&str, &str, &str, Option<&str>),
            Vec<&ServiceBindingImpact>,
        > = FxHashMap::default();
        for impact in &result.service_binding_impacts {
            by_binding
                .entry((
                    &impact.caller_package,
                    &impact.callee_package,
                    &impact.binding_name,
                    impact.environment.as_deref(),
                ))
                .or_default()
                .push(impact);
        }

        let mut binding_keys: Vec<_> = by_binding.keys().collect();
        binding_keys.sort();

        for (caller, callee, binding, env) in binding_keys {
            let impacts = &by_binding[&(*caller, *callee, *binding, *env)];
            let env_suffix = match env {
                Some(e) => format!(" [{}]", e),
                None => String::new(),
            };
            writeln!(
                writer,
                "{} -> {} (via {} binding){}:",
                caller, callee, binding, env_suffix
            )?;

            for impact in impacts {
                let exact = service_calls.group(caller, *env, &impact.affected_call_sites);
                format_service_binding_impact(writer, impact, &exact)?;
            }
            writeln!(writer)?;
        }
        service_calls.format_ambiguous(writer)?;
    }

    if !result.forwards_compat_impacts.is_empty() {
        let mut forwards_calls = CallSites::default();
        writeln!(writer, "=== Forwards Compatibility Issues ===")?;
        writeln!(writer)?;
        writeln!(
            writer,
            "The base version may not support these calls from new code."
        )?;
        writeln!(
            writer,
            "During gradual rollout, new callers may fail when hitting old service instances."
        )?;
        writeln!(writer)?;

        // Group by (caller, callee, binding, environment)
        let mut by_binding: FxHashMap<
            (&str, &str, &str, Option<&str>),
            Vec<&ForwardsCompatImpact>,
        > = FxHashMap::default();
        for impact in &result.forwards_compat_impacts {
            by_binding
                .entry((
                    &impact.caller_package,
                    &impact.callee_package,
                    &impact.binding_name,
                    impact.environment.as_deref(),
                ))
                .or_default()
                .push(impact);
        }

        let mut binding_keys: Vec<_> = by_binding.keys().collect();
        binding_keys.sort();

        for (caller, callee, binding, env) in binding_keys {
            let impacts = &by_binding[&(*caller, *callee, *binding, *env)];
            let env_suffix = match env {
                Some(e) => format!(" [{}]", e),
                None => String::new(),
            };
            writeln!(
                writer,
                "{} -> {} (via {} binding){}:",
                caller, callee, binding, env_suffix
            )?;

            for impact in impacts {
                let exact = forwards_calls.group(caller, *env, &impact.affected_call_sites);
                format_forwards_compat_impact(writer, impact, &exact)?;
            }
            writeln!(writer)?;
        }
        forwards_calls.format_ambiguous(writer)?;
    }

    // Summary
    writeln!(writer, "=== Summary ===")?;
    writeln!(
        writer,
        "{} packages analyzed{}",
        result.summary.packages_analyzed,
        result
            .summary
            .environment
            .as_ref()
            .map(|e| format!(" ({} environment)", e))
            .unwrap_or_default()
    )?;
    if incomplete.is_some() {
        writeln!(writer, "Call site coverage is incomplete")?;
    }
    if incomplete.is_none() || result.summary.breaking_changes_count > 0 {
        writeln!(
            writer,
            "{} breaking changes found",
            result.summary.breaking_changes_count
        )?;
    }
    if result.summary.service_binding_impacts_count > 0 {
        let ambiguous = service_calls.ambiguous.len();
        let total_call_sites = service_calls.exact.len() + ambiguous;

        writeln!(
            writer,
            "{} service binding impacts",
            result.summary.service_binding_impacts_count
        )?;

        if ambiguous > 0 {
            writeln!(
                writer,
                "{total_call_sites} call sites affected ({ambiguous} ambiguous)"
            )?;
        } else if total_call_sites > 0 {
            writeln!(writer, "{} call sites affected", total_call_sites)?;
        }
    }
    if result.summary.forwards_compat_impacts_count > 0 {
        writeln!(
            writer,
            "{} forwards compatibility issues",
            result.summary.forwards_compat_impacts_count
        )?;
    }

    Ok(())
}

type CallLocation<'a> = (&'a str, Option<&'a str>, &'a str, u32, u32, &'a str);

#[derive(Default)]
struct CallSites<'a> {
    exact: FxHashSet<CallLocation<'a>>,
    ambiguous: BTreeMap<CallLocation<'a>, &'a RpcCallSite>,
}

impl<'a> CallSites<'a> {
    fn group(
        &mut self,
        caller: &'a str,
        environment: Option<&'a str>,
        sites: &'a [RpcCallSite],
    ) -> Vec<&'a RpcCallSite> {
        let mut exact = Vec::new();
        for site in sites {
            let location = (
                caller,
                environment,
                site.file_path.as_str(),
                site.line,
                site.column,
                site.callee_method.as_str(),
            );
            if site.ambiguous_bindings.is_empty() {
                self.exact.insert(location);
                exact.push(site);
            } else {
                self.ambiguous.insert(location, site);
            }
        }
        exact
    }

    fn format_ambiguous(&self, writer: &mut impl Write) -> std::io::Result<()> {
        for ((caller, environment, ..), site) in &self.ambiguous {
            let suffix = environment
                .map(|env| format!(" [{env}]"))
                .unwrap_or_default();
            writeln!(
                writer,
                "  {}{} calls {}() (ambiguous binding: {})",
                caller,
                suffix,
                site.callee_method,
                site.ambiguous_bindings.join(", ")
            )?;
            format_call_site(writer, site)?;
            writeln!(writer)?;
        }
        Ok(())
    }
}

fn format_service_binding_impact<W: Write>(
    writer: &mut W,
    impact: &ServiceBindingImpact,
    exact: &[&RpcCallSite],
) -> std::io::Result<()> {
    let change = &impact.breaking_change;
    match change {
        BreakingChange::MethodRemoved {
            method_name,
            class_name,
            ..
        } => {
            writeln!(writer, "  X {}.{}() was removed", class_name, method_name)?;
            writeln!(
                writer,
                "    {} may call this method via env.{}.{}()",
                impact.caller_package, impact.binding_name, method_name
            )?;
        }
        BreakingChange::ReturnTypeChanged {
            method_name,
            class_name,
            old_type,
            new_type,
            reason,
            ..
        } => {
            writeln!(
                writer,
                "  X {}.{}() return type changed",
                class_name, method_name
            )?;
            if old_type != new_type {
                writeln!(writer, "    - Was: {}", old_type)?;
                writeln!(writer, "    - Now: {}", new_type)?;
            }
            writeln!(writer, "    {}", reason)?;
        }
        BreakingChange::ParameterTypeChanged {
            method_name,
            class_name,
            param_name,
            old_type,
            new_type,
            reason,
            ..
        } => {
            writeln!(
                writer,
                "  X {}.{}() parameter '{}' type changed",
                class_name, method_name, param_name
            )?;
            if old_type != new_type {
                writeln!(writer, "    - Was: {}", old_type)?;
                writeln!(writer, "    - Now: {}", new_type)?;
            }
            writeln!(writer, "    {}", reason)?;
        }
        _ => {
            // Generic format for other change types
            format_change(writer, change)?;
        }
    }

    if !exact.is_empty() {
        writeln!(writer)?;
        writeln!(
            writer,
            "    Affected call sites in {}:",
            impact.caller_package
        )?;
        for site in exact {
            format_call_site(writer, site)?;
        }
    }

    Ok(())
}

/// Format a single call site for human output.
fn format_call_site<W: Write>(writer: &mut W, site: &RpcCallSite) -> std::io::Result<()> {
    let location = format!("{}:{}:{}", site.file_path, site.line, site.column);
    let context = match &site.stub_source {
        StubSource::DirectEnvAccess => String::new(),
        StubSource::DurableObjectGet => " [via DO.get()]".to_string(),
        StubSource::Variable { variable_name } => format!(" [via variable: {}]", variable_name),
        StubSource::Proxy {
            wrapper_function, ..
        } => format!(" [via proxy: {}]", wrapper_function),
        StubSource::Typed { rpc_interface } => format!(" [via typed stub: {}]", rpc_interface),
    };

    writeln!(
        writer,
        "      -> {} in {}(){}",
        location, site.caller_function, context
    )?;
    if let Some(reason) = &site.incompatibility {
        writeln!(writer, "         {reason}")?;
    }
    Ok(())
}

fn format_forwards_compat_impact<W: Write>(
    writer: &mut W,
    impact: &ForwardsCompatImpact,
    exact: &[&RpcCallSite],
) -> std::io::Result<()> {
    let change = &impact.breaking_change;
    match change {
        ForwardsBreakingChange::SignatureMismatch {
            class_name,
            method_name,
            changes,
        } => {
            writeln!(
                writer,
                "  ! Deployed {class_name}.{method_name}() may not satisfy the new contract"
            )?;
            for change in changes {
                format_change(writer, change)?;
            }
        }
        ForwardsBreakingChange::MethodNotInBase {
            method_name,
            class_name,
        } => {
            let qualifier = if exact.is_empty() && !impact.affected_call_sites.is_empty() {
                "possibly "
            } else {
                ""
            };
            writeln!(
                writer,
                "  ! Method '{}.{}()' {qualifier}called but doesn't exist in base implementation",
                class_name, method_name
            )?;
            writeln!(
                writer,
                "    New callers may fail when running against old {} instances",
                impact.callee_package
            )?;
        }
    }

    if !exact.is_empty() {
        writeln!(writer)?;
        writeln!(writer, "    Call sites:")?;
        for site in exact {
            format_call_site(writer, site)?;
        }
    }

    Ok(())
}

/// Report monorepo results in JSON format.
fn report_monorepo_json<W: Write>(writer: &mut W, result: &MonorepoResult) -> std::io::Result<()> {
    let json = serde_json::to_string_pretty(result)
        .map_err(|e| std::io::Error::other(format!("JSON serialization error: {}", e)))?;

    writeln!(writer, "{}", json)
}

/// Create a MonorepoResult from package results and service binding impacts.
pub fn create_monorepo_result(
    packages: Vec<PackageResult>,
    service_binding_impacts: Vec<ServiceBindingImpact>,
    forwards_compat_impacts: Vec<ForwardsCompatImpact>,
    environment: Option<String>,
) -> MonorepoResult {
    let packages_analyzed = packages.len();
    let breaking_changes_count: usize = packages.iter().map(|p| p.breaking_changes.len()).sum();
    let service_binding_impacts_count = service_binding_impacts.len();
    let forwards_compat_impacts_count = forwards_compat_impacts.len();

    MonorepoResult {
        coverage: None,
        packages,
        service_binding_impacts,
        forwards_compat_impacts,
        summary: MonorepoSummary {
            packages_analyzed,
            environment,
            breaking_changes_count,
            service_binding_impacts_count,
            forwards_compat_impacts_count,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_human_format_no_changes() {
        let mut output = Vec::new();
        report(&mut output, &[], 5, OutputFormat::Human).unwrap();
        let output_str = String::from_utf8(output).unwrap();
        assert!(output_str.contains("No breaking changes detected"));
        assert!(output_str.contains("5 classes checked"));
    }

    #[test]
    fn test_human_format_with_changes() {
        let changes = vec![BreakingChange::MethodRemoved {
            class_name: "MyClass".to_string(),
            method_name: "doSomething".to_string(),
            file_path: "src/test.ts".to_string(),
            package_name: None,
            location: None,
        }];

        let mut output = Vec::new();
        report(&mut output, &changes, 2, OutputFormat::Human).unwrap();
        let output_str = String::from_utf8(output).unwrap();
        assert!(output_str.contains("Breaking Changes Detected"));
        assert!(output_str.contains("MyClass"));
        assert!(output_str.contains("doSomething"));
    }

    #[test]
    fn test_json_format() {
        let changes = vec![BreakingChange::MethodRemoved {
            class_name: "MyClass".to_string(),
            method_name: "doSomething".to_string(),
            file_path: "src/test.ts".to_string(),
            package_name: None,
            location: None,
        }];

        let mut output = Vec::new();
        report(&mut output, &changes, 2, OutputFormat::Json).unwrap();
        let output_str = String::from_utf8(output).unwrap();

        // Should be valid JSON
        let parsed: ComparisonResult = serde_json::from_str(&output_str).unwrap();
        assert_eq!(parsed.breaking_changes.len(), 1);
        assert_eq!(parsed.summary.classes_checked, 2);
    }

    #[test]
    fn test_human_format_with_forwards_compat_no_changes() {
        let mut output = Vec::new();
        report_with_forwards_compat(&mut output, &[], &[], 5, OutputFormat::Human).unwrap();
        let output_str = String::from_utf8(output).unwrap();
        assert!(output_str.contains("No breaking changes detected"));
        assert!(output_str.contains("5 classes checked"));
    }

    #[test]
    fn test_human_format_with_forwards_compat_only() {
        let forwards_impacts = vec![ForwardsCompatImpact {
            caller_package: "api-gateway".to_string(),
            callee_package: "user-service".to_string(),
            binding_name: "UserWorker".to_string(),
            breaking_change: ForwardsBreakingChange::MethodNotInBase {
                method_name: "newMethod".to_string(),
                class_name: "UserWorker".to_string(),
            },
            affected_call_sites: vec![],
            environment: None,
        }];

        let mut output = Vec::new();
        report_with_forwards_compat(&mut output, &[], &forwards_impacts, 3, OutputFormat::Human)
            .unwrap();
        let output_str = String::from_utf8(output).unwrap();

        assert!(output_str.contains("Forwards Compatibility Issues"));
        assert!(output_str.contains("UserWorker.newMethod()"));
        assert!(output_str.contains("3 classes checked"));
        assert!(output_str.contains("0 breaking changes"));
        assert!(output_str.contains("1 forwards compat issue"));
    }

    #[test]
    fn test_human_format_with_both_breaking_and_forwards_compat() {
        let breaking_changes = vec![BreakingChange::MethodRemoved {
            class_name: "MyClass".to_string(),
            method_name: "oldMethod".to_string(),
            file_path: "src/test.ts".to_string(),
            package_name: None,
            location: None,
        }];

        let forwards_impacts = vec![ForwardsCompatImpact {
            caller_package: "api-gateway".to_string(),
            callee_package: "user-service".to_string(),
            binding_name: "UserWorker".to_string(),
            breaking_change: ForwardsBreakingChange::MethodNotInBase {
                method_name: "newMethod".to_string(),
                class_name: "UserWorker".to_string(),
            },
            affected_call_sites: vec![],
            environment: None,
        }];

        let mut output = Vec::new();
        report_with_forwards_compat(
            &mut output,
            &breaking_changes,
            &forwards_impacts,
            5,
            OutputFormat::Human,
        )
        .unwrap();
        let output_str = String::from_utf8(output).unwrap();

        // Should have both sections
        assert!(output_str.contains("Breaking Changes Detected"));
        assert!(output_str.contains("Forwards Compatibility Issues"));
        assert!(output_str.contains("MyClass"));
        assert!(output_str.contains("oldMethod"));
        assert!(output_str.contains("UserWorker.newMethod()"));
        assert!(output_str.contains("5 classes checked, 1 breaking changes, 1 forwards compat"));
    }

    #[test]
    fn test_json_format_with_forwards_compat() {
        let breaking_changes = vec![BreakingChange::MethodRemoved {
            class_name: "MyClass".to_string(),
            method_name: "oldMethod".to_string(),
            file_path: "src/test.ts".to_string(),
            package_name: None,
            location: None,
        }];

        let forwards_impacts = vec![ForwardsCompatImpact {
            caller_package: "api-gateway".to_string(),
            callee_package: "user-service".to_string(),
            binding_name: "UserWorker".to_string(),
            breaking_change: ForwardsBreakingChange::MethodNotInBase {
                method_name: "newMethod".to_string(),
                class_name: "UserWorker".to_string(),
            },
            affected_call_sites: vec![],
            environment: None,
        }];

        let mut output = Vec::new();
        report_with_forwards_compat(
            &mut output,
            &breaking_changes,
            &forwards_impacts,
            5,
            OutputFormat::Json,
        )
        .unwrap();
        let output_str = String::from_utf8(output).unwrap();

        // Should be valid JSON
        let parsed: serde_json::Value = serde_json::from_str(&output_str).unwrap();

        // Check structure
        assert_eq!(parsed["summary"]["classes_checked"], 5);
        assert_eq!(parsed["summary"]["breaking_changes_count"], 1);
        assert_eq!(parsed["summary"]["forwards_compat_impacts_count"], 1);
        assert_eq!(parsed["breaking_changes"].as_array().unwrap().len(), 1);
        assert_eq!(
            parsed["forwards_compat_impacts"].as_array().unwrap().len(),
            1
        );
    }
}
