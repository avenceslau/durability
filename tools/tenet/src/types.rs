use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub use tenet_core::types::*;

/// Tracks the origin of a type (which package defines it).
#[derive(Debug, Clone)]
pub struct TypeOrigin {
    /// Package name (e.g., "@myorg/shared")
    pub package_name: Option<String>,
    /// File path where the type is defined
    pub file_path: String,
    /// Name of the type
    pub type_name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CallerRevision {
    Base,
    Head,
}

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct UnresolvedCaller {
    pub revision: CallerRevision,
    pub caller: String,
    pub method: String,
    pub location: String,
}

impl UnresolvedCaller {
    pub fn diagnostic(&self) -> crate::TenetError {
        crate::TenetError::UnresolvedCaller {
            revision: match self.revision {
                CallerRevision::Base => "base",
                CallerRevision::Head => "head",
            },
            caller: self.caller.clone(),
            method: self.method.clone(),
            location: self.location.clone(),
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct WorkspaceCoverage {
    pub forward: String,
    pub skipped_packages: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub incomplete: bool,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub unresolved_callers: BTreeSet<UnresolvedCaller>,
}

impl WorkspaceCoverage {
    pub fn new(check_forwards: bool, no_callsite_analysis: bool) -> Self {
        let forward = match (check_forwards, no_callsite_analysis) {
            (false, _) => "disabled",
            (true, true) => "conservative",
            (true, false) => "callsites",
        };
        Self {
            forward: forward.to_string(),
            skipped_packages: Default::default(),
            incomplete: false,
            unresolved_callers: BTreeSet::new(),
        }
    }

    pub(crate) fn record_unresolved(
        &mut self,
        revision: CallerRevision,
        caller: &str,
        method: &str,
        locations: &[String],
    ) {
        for location in locations {
            self.incomplete = true;
            self.unresolved_callers.insert(UnresolvedCaller {
                revision,
                caller: caller.to_owned(),
                method: method.to_owned(),
                location: location.clone(),
            });
        }
    }

    pub fn ensure_complete(&self) -> crate::Result<()> {
        if let Some(first) = self.unresolved_callers.first() {
            return Err(first.diagnostic());
        }
        Ok(())
    }
}

/// Result of analyzing a monorepo.
#[derive(Debug, Serialize, Deserialize)]
pub struct MonorepoResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage: Option<WorkspaceCoverage>,
    /// Results for each analyzed package
    pub packages: Vec<PackageResult>,
    /// Service binding impacts (cross-worker breaking changes)
    pub service_binding_impacts: Vec<ServiceBindingImpact>,
    /// Forwards compatibility impacts (new callers on old implementations)
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub forwards_compat_impacts: Vec<ForwardsCompatImpact>,
    /// Summary of the analysis
    pub summary: MonorepoSummary,
}

/// Result for a single package in the monorepo.
#[derive(Debug, Serialize, Deserialize)]
pub struct PackageResult {
    /// Package name (from package.json)
    pub package_name: String,
    /// Package path (relative to workspace root)
    pub package_path: String,
    /// Breaking changes found in this package
    pub breaking_changes: Vec<BreakingChange>,
    /// Number of classes checked in this package
    pub classes_checked: usize,
}

/// Impact of a breaking change on a service binding.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServiceBindingImpact {
    /// Package that calls the service (caller)
    pub caller_package: String,
    /// Package that provides the service (callee)
    pub callee_package: String,
    /// Binding name in the caller's wrangler config
    pub binding_name: String,
    /// The underlying breaking change in the callee
    pub breaking_change: BreakingChange,
    /// Call sites in the caller affected by this breaking change
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub affected_call_sites: Vec<RpcCallSite>,
    /// Environment name where this binding is defined (None for base/default config)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<String>,
}

/// Summary of monorepo analysis.
#[derive(Debug, Serialize, Deserialize)]
pub struct MonorepoSummary {
    /// Number of packages analyzed
    pub packages_analyzed: usize,
    /// Environment being analyzed (if specified)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub environment: Option<String>,
    /// Total breaking changes across all packages
    pub breaking_changes_count: usize,
    /// Number of service binding impacts
    pub service_binding_impacts_count: usize,
    /// Number of forwards compatibility impacts
    #[serde(default)]
    pub forwards_compat_impacts_count: usize,
}

// =============================================================================
// Caller Detection Types
// =============================================================================

#[derive(Debug, Clone, Default)]
pub(crate) enum ResultUse {
    #[default]
    Unknown,
    Discarded,
    Fields(Vec<String>),
}

/// Call locations use one-based line and column numbers.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RpcCallSite {
    #[serde(skip)]
    pub(crate) literal_arguments: Option<Vec<ResolvedType>>,
    #[serde(skip)]
    pub(crate) result_use: ResultUse,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incompatibility: Option<String>,
    /// File where the call occurs (relative path)
    pub file_path: String,
    pub caller_function: String,
    pub line: u32,
    pub column: u32,
    pub binding_name: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ambiguous_bindings: Vec<String>,
    pub callee_method: String,
    pub stub_source: StubSource,
}

/// How a stub reference was obtained.
///
/// Tracks the provenance of a stub to help developers understand
/// how the RPC call was made.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum StubSource {
    /// Direct env access: `env.BINDING.method()`
    DirectEnvAccess,
    /// DO get pattern: `env.DO.get(id).method()`
    DurableObjectGet,
    /// Via variable assignment: `const stub = ...; stub.method()`
    Variable {
        /// Name of the variable holding the stub
        variable_name: String,
    },
    /// A wrapper can obscure whether a method acts on a namespace or a stub.
    /// Keep that distinction even for nested wrappers.
    Proxy {
        /// Name of the wrapper function
        wrapper_function: String,
        /// True when the wrapper returns a DurableObjectNamespace (e.g. `scopedNamespace`),
        /// so internal DO methods (idFromName/get/...) on its result are not RPC calls.
        #[serde(default)]
        wraps_namespace: bool,
    },
    /// Resolved from TypeScript type information: the call receiver's type
    /// identified the callee RPC interface, independent of how the stub was
    /// produced (direct, variable, wrapper, factory, etc.).
    Typed {
        /// Interface names link typed receivers to bindings when a factory
        /// hides the original namespace access.
        rpc_interface: String,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CallerDetectionResult {
    pub call_sites: Vec<RpcCallSite>,
    #[serde(skip)]
    pub unresolved_receiver_locations_by_method: BTreeMap<String, Vec<String>>,
}

// =============================================================================
// Forwards Compatibility Types
// =============================================================================

/// Forwards compatibility breaking change variants.
/// These represent issues where new callers may fail on old implementations
/// during gradual rollouts.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum ForwardsBreakingChange {
    SignatureMismatch {
        method_name: String,
        class_name: String,
        changes: Vec<BreakingChange>,
    },
    MethodNotInBase {
        method_name: String,
        class_name: String,
    },
}

impl ForwardsBreakingChange {
    pub fn method_name(&self) -> &str {
        match self {
            ForwardsBreakingChange::SignatureMismatch { method_name, .. }
            | ForwardsBreakingChange::MethodNotInBase { method_name, .. } => method_name,
        }
    }

    pub fn class_name(&self) -> &str {
        match self {
            ForwardsBreakingChange::SignatureMismatch { class_name, .. }
            | ForwardsBreakingChange::MethodNotInBase { class_name, .. } => class_name,
        }
    }
}

/// Impact of a forwards compatibility issue on a service binding.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ForwardsCompatImpact {
    /// Package that calls the service (caller) - deploying new code
    pub caller_package: String,
    /// Package that provides the service (callee) - may still be running old version
    pub callee_package: String,
    /// Binding name in the caller's wrangler config
    pub binding_name: String,
    /// The forwards compatibility breaking change
    pub breaking_change: ForwardsBreakingChange,
    /// Call sites where this issue manifests
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub affected_call_sites: Vec<RpcCallSite>,
    /// Environment name where this binding is defined
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<String>,
}
