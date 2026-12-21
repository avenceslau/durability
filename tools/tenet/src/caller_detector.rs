//! A changed RPC signature matters to callers even when the receiver is hidden
//! behind variables, wrappers or factories. Track those paths back to bindings.

use crate::type_checker::TypeCheckerClient;
use crate::types::{CallerDetectionResult, ResolvedType, ResultUse, RpcCallSite, StubSource};
use oxc::ast::ast::*;
use oxc::ast_visit::walk;
use oxc::ast_visit::Visit;
use oxc::span::{GetSpan, Span};
use rustc_hash::{FxHashMap, FxHashSet};
use std::cell::RefCell;
use tracing::{debug, trace};

/// TypeScript binding wrapper types whose single type argument names the callee
/// RPC interface: `DurableObjectNamespace<I>`, `DurableObjectStub<I>`,
/// `Service<I>`, `Fetcher<I>`.
const STUB_WRAPPER_TYPES: [&str; 4] = [
    "DurableObjectNamespace",
    "DurableObjectStub",
    "Service",
    "Fetcher",
];

/// Helper for converting byte offsets to line/column positions.
/// Pre-computes line start positions for efficient lookups.
pub struct SourcePosition {
    /// Byte offsets of line starts (index 0 = start of line 0)
    line_starts: Vec<u32>,
}

impl SourcePosition {
    /// Create a new SourcePosition from source text.
    pub fn new(source: &str) -> Self {
        let mut line_starts = vec![0];
        for (i, ch) in source.char_indices() {
            if ch == '\n' {
                line_starts.push((i + 1) as u32);
            }
        }
        Self { line_starts }
    }

    /// Convert a byte offset to (line, column) where both are 1-based.
    pub fn offset_to_position(&self, offset: u32) -> (u32, u32) {
        // Binary search for the line containing this offset
        let line = match self.line_starts.binary_search(&offset) {
            Ok(exact) => exact,
            Err(insert_pos) => insert_pos.saturating_sub(1),
        };
        let line_start = self.line_starts[line];
        let column = offset - line_start;
        // Return 1-based line and column
        ((line + 1) as u32, (column + 1))
    }
}

/// Information about a tracked stub variable.
#[derive(Debug, Clone)]
struct TrackedStub {
    /// The binding name (e.g., "BACKEND", "USER_DO")
    /// None if this is an object container with properties but no direct binding
    binding_name: Option<String>,
    /// How the stub was obtained (preserved for accurate reporting)
    #[allow(dead_code)]
    stub_source: Option<StubSource>,
    /// Properties of this object that contain stubs (for object literals)
    /// e.g., `{ a: env.BINDING }` would have properties["a"] = TrackedStub
    properties: FxHashMap<String, TrackedStub>,
}

/// Visitor for detecting RPC call sites in TypeScript code.
pub struct CallerDetector<'a> {
    /// File path being analyzed (relative)
    file_path: String,

    /// Current function context for caller_function field
    current_function: Option<String>,

    /// Stack of function names for nested functions
    function_stack: Vec<String>,

    /// Stack of variable scopes for tracking stub references
    /// Each scope is a HashMap mapping variable name -> tracked stub info
    /// Variables are scoped per function to prevent cross-function leakage
    stub_variable_scopes: Vec<FxHashMap<String, TrackedStub>>,

    /// Collected call sites
    call_sites: Vec<RpcCallSite>,
    pending_result_use: Option<(Span, ResultUse)>,
    concise_arrow_body: Option<Span>,

    /// Source position helper for line/column
    source_position: SourcePosition,

    /// Known binding names from wrangler config (optional)
    /// If provided, only calls through these bindings are detected
    known_bindings: Option<&'a [String]>,

    /// Known proxy/wrapper function names that return stubs
    known_proxy_functions: FxHashMap<String, ()>,

    /// Optional type checker client for type verification.
    /// When provided, passthrough wrappers are verified by checking that
    /// the function's return type matches its argument type.
    checker_client: Option<&'a RefCell<TypeCheckerClient>>,

    /// File URI for type checker queries (only set if checker_client is Some)
    file_uri: Option<String>,

    /// Cache for namespace type checks to avoid redundant type checker queries.
    /// Maps variable name -> is_namespace_like (DurableObjectNamespace, Fetcher, Service).
    /// Cleared on each function scope entry.
    namespace_variable_cache: FxHashMap<String, bool>,

    /// Map of RPC interface name -> binding name(s), used by the type-driven
    /// detection path to translate a receiver's type into a wrangler binding.
    interface_to_binding: Option<&'a FxHashMap<String, Vec<String>>>,

    /// Method names defined by head RPC classes. When set, the type-driven path
    /// only queries the type checker for member calls whose name is in this set, so ordinary
    /// calls (`.map`, `.then`, `console.log`, ...) never trigger a hover.
    rpc_method_names: Option<&'a FxHashSet<String>>,

    /// Dedup of already-recorded call sites, keyed by (span_start, binding, method).
    /// Prevents the type-driven and heuristic paths from double-recording a call.
    recorded: FxHashSet<(u32, String, String)>,
}

impl<'a> CallerDetector<'a> {
    /// Create a new CallerDetector for analyzing a file.
    pub fn new(file_path: String, source: &str) -> Self {
        Self {
            file_path,
            current_function: None,
            function_stack: Vec::new(),
            // Initialize with one global scope
            stub_variable_scopes: vec![FxHashMap::default()],
            call_sites: Vec::new(),
            pending_result_use: None,
            concise_arrow_body: None,
            source_position: SourcePosition::new(source),
            known_bindings: None,
            known_proxy_functions: FxHashMap::default(),
            checker_client: None,
            file_uri: None,
            namespace_variable_cache: FxHashMap::default(),
            interface_to_binding: None,
            rpc_method_names: None,
            recorded: FxHashSet::default(),
        }
    }

    /// Set the RPC-interface -> binding map used by type-driven detection.
    pub fn with_interface_bindings(mut self, map: &'a FxHashMap<String, Vec<String>>) -> Self {
        self.interface_to_binding = Some(map);
        self
    }

    /// Set the set of head RPC method names used to gate type-driven type checker queries.
    pub fn with_rpc_method_names(mut self, names: &'a FxHashSet<String>) -> Self {
        self.rpc_method_names = Some(names);
        self
    }

    /// Set known binding names from wrangler config.
    ///
    /// When set, only calls through these specific bindings are detected.
    /// If not set, all `env.ANYTHING` patterns are considered potential bindings.
    pub fn with_known_bindings(mut self, bindings: &'a [String]) -> Self {
        self.known_bindings = Some(bindings);
        self
    }

    /// Add a known proxy/wrapper function name.
    ///
    /// Calls on results of these functions will be tracked as RPC calls
    /// with `StubSource::Proxy`.
    pub fn add_proxy_function(&mut self, name: &str) {
        self.known_proxy_functions.insert(name.to_string(), ());
    }

    /// Set type checker client for type-based passthrough verification.
    ///
    /// When provided, passthrough wrapper detection will verify that the
    /// function's return type matches its argument type (exact string match).
    /// If the type checker is not provided or type verification fails, falls back to
    /// heuristic detection (any stub passed as argument = passthrough).
    pub fn with_checker_client(
        mut self,
        client: &'a RefCell<TypeCheckerClient>,
        file_uri: String,
    ) -> Self {
        self.checker_client = Some(client);
        self.file_uri = Some(file_uri);
        self
    }

    /// Consume the detector and return the detection result.
    pub fn into_result(self) -> CallerDetectionResult {
        CallerDetectionResult {
            call_sites: self.call_sites,
        }
    }

    /// Get the current function name, or "<module>" if at top level.
    fn current_function_name(&self) -> String {
        self.current_function
            .clone()
            .unwrap_or_else(|| "<module>".to_string())
    }

    /// Check if a binding name is known/valid.
    fn is_known_binding(&self, name: &str) -> bool {
        match &self.known_bindings {
            Some(bindings) => bindings.iter().any(|b| b == name),
            // If no known bindings provided, accept any UPPER_CASE name
            // as a potential binding (common Cloudflare convention)
            None => name.chars().all(|c| c.is_uppercase() || c == '_'),
        }
    }

    /// Try to extract binding info from an expression.
    ///
    /// Returns Some((binding_name, stub_source)) if the expression resolves to a stub.
    fn analyze_stub_expression(&self, expr: &Expression) -> Option<(String, StubSource)> {
        match expr {
            // Direct env access: env.BINDING
            // Also handles property access on tracked variables: obj.prop where obj is tracked
            Expression::StaticMemberExpression(member) => {
                // First check for direct env access: env.BINDING
                if self.is_env_access(&member.object) {
                    let binding_name = member.property.name.to_string();
                    if self.is_known_binding(&binding_name) {
                        return Some((binding_name, StubSource::DirectEnvAccess));
                    }
                }

                // Check for property access on a tracked variable: obj.prop
                // where obj is a tracked object with properties
                if let Expression::Identifier(id) = &member.object {
                    let var_name = id.name.to_string();
                    if let Some(tracked) = self.lookup_stub_variable(&var_name) {
                        // Look up the property in the tracked object
                        let prop_name = member.property.name.as_str();
                        if let Some(prop_stub) = tracked.properties.get(prop_name) {
                            if let Some(ref binding_name) = prop_stub.binding_name {
                                return Some((
                                    binding_name.clone(),
                                    StubSource::Variable {
                                        variable_name: format!("{}.{}", var_name, prop_name),
                                    },
                                ));
                            }
                        }
                    }
                }
                None
            }

            // Variable reference: check if it's a tracked stub
            Expression::Identifier(id) => {
                let var_name = id.name.to_string();
                if let Some(tracked) = self.lookup_stub_variable(&var_name) {
                    // Only return if this variable directly holds a binding
                    if let Some(ref binding_name) = tracked.binding_name {
                        return Some((
                            binding_name.clone(),
                            StubSource::Variable {
                                variable_name: var_name,
                            },
                        ));
                    }
                }
                None
            }

            // Call expression: check for DO.get() pattern or proxy functions
            Expression::CallExpression(call) => self.analyze_call_for_stub(call),

            _ => None,
        }
    }

    /// Analyze a call expression to see if it returns a stub.
    ///
    /// Handles patterns like:
    /// - `env.USER_DO.get(id)` -> DurableObjectGet
    /// - `proxyFn(() => ...)` -> Proxy (arrow function pattern)
    /// - `proxyFn(stubVar)` -> Proxy (passthrough pattern)
    fn analyze_call_for_stub(&self, call: &CallExpression) -> Option<(String, StubSource)> {
        // A stub getter on a namespace (env.DO_NAMESPACE.get(id), getByName, getExisting) returns the
        // stub whose methods are the RPCs, so calls on its result are attributed to the binding.
        if let Expression::StaticMemberExpression(member) = &call.callee {
            if is_stub_getter(&member.property.name) {
                // Check if the object is env.DO_NAMESPACE
                if let Expression::StaticMemberExpression(namespace_access) = &member.object {
                    if self.is_env_access(&namespace_access.object) {
                        let binding_name = namespace_access.property.name.to_string();
                        if self.is_known_binding(&binding_name) {
                            return Some((binding_name, StubSource::DurableObjectGet));
                        }
                    }
                }
                // Check if the object is a tracked DO namespace variable
                if let Expression::Identifier(id) = &member.object {
                    let var_name = id.name.to_string();
                    if let Some(tracked) = self.lookup_stub_variable(&var_name) {
                        if let Some(ref binding_name) = tracked.binding_name {
                            return Some((binding_name.clone(), StubSource::DurableObjectGet));
                        }
                    }
                }

                // Check if the object is a property access on a tracked variable: obj.prop.get()/getByName()
                // e.g., namespace.a.getByName(id) where namespace = { a: env.BINDING }
                if let Expression::StaticMemberExpression(prop_access) = &member.object {
                    if let Expression::Identifier(id) = &prop_access.object {
                        let var_name = id.name.to_string();
                        if let Some(tracked) = self.lookup_stub_variable(&var_name) {
                            // Look up the property in the tracked object
                            let prop_name = prop_access.property.name.as_str();
                            if let Some(prop_stub) = tracked.properties.get(prop_name) {
                                if let Some(ref binding_name) = prop_stub.binding_name {
                                    return Some((
                                        binding_name.clone(),
                                        StubSource::DurableObjectGet,
                                    ));
                                }
                            }
                        }
                    }
                }
            }
        }

        // Check for passthrough wrapper function pattern.
        // This handles:
        // - someFunc(stubVar).method() where someFunc returns the same type as its input
        // - someFunc(() => stub).method() where the callback returns a stub
        // We detect this by checking if any argument resolves to a stub (directly or via callback).
        if let Some((binding, wrapper_func, wraps_namespace)) = self.check_passthrough_wrapper(call)
        {
            return Some((
                binding,
                StubSource::Proxy {
                    wrapper_function: wrapper_func,
                    wraps_namespace,
                },
            ));
        }

        None
    }

    /// Analyze an object expression to extract stub properties.
    ///
    /// Handles patterns like:
    /// - `{ a: env.BINDING }` -> TrackedStub with properties["a"] = binding
    /// - `{ a: env.BINDING, b: env.OTHER }` -> TrackedStub with multiple properties
    ///
    /// Returns Some(TrackedStub) if the object contains any stub properties.
    fn analyze_object_expression(&self, obj: &ObjectExpression) -> Option<TrackedStub> {
        let mut properties = FxHashMap::default();

        for prop in &obj.properties {
            match prop {
                ObjectPropertyKind::ObjectProperty(obj_prop) => {
                    // Get the property key name
                    let key_name = match &obj_prop.key {
                        PropertyKey::StaticIdentifier(id) => Some(id.name.to_string()),
                        PropertyKey::StringLiteral(lit) => Some(lit.value.to_string()),
                        _ => None,
                    };

                    if let Some(key) = key_name {
                        // Analyze the property value
                        if let Some((binding_name, stub_source)) =
                            self.analyze_stub_expression(&obj_prop.value)
                        {
                            trace!(
                                property = %key,
                                binding = %binding_name,
                                "Found stub in object property"
                            );
                            properties.insert(
                                key,
                                TrackedStub {
                                    binding_name: Some(binding_name),
                                    stub_source: Some(stub_source),
                                    properties: FxHashMap::default(),
                                },
                            );
                        }
                    }
                }
                ObjectPropertyKind::SpreadProperty(_) => {
                    // Spread properties are complex to track, skip for now
                }
            }
        }

        if properties.is_empty() {
            None
        } else {
            Some(TrackedStub {
                binding_name: None,
                stub_source: None,
                properties,
            })
        }
    }

    /// The boolean distinguishes wrappers around namespaces from those around stubs.
    /// Namespace operations such as get() must not count as RPC calls.
    fn check_passthrough_wrapper(&self, call: &CallExpression) -> Option<(String, String, bool)> {
        // Get the wrapper function name
        let wrapper_func = self.get_callee_name(call)?;

        // Check each argument to see if it resolves to a stub
        for (arg_idx, arg) in call.arguments.iter().enumerate() {
            // Check for arrow function callback pattern: () => stub or () => env.DO.get(id)
            if let Argument::ArrowFunctionExpression(arrow) = arg {
                if let Some(body_expr) = self.get_arrow_body_expression(arrow) {
                    if let Some((binding, source)) = self.analyze_stub_expression(body_expr) {
                        trace!(
                            wrapper = %wrapper_func,
                            binding = %binding,
                            arg_idx,
                            "Detected passthrough wrapper with arrow function callback"
                        );
                        return Some((binding, wrapper_func, source_returns_namespace(&source)));
                    }
                }
            }

            // Convert Argument to Expression (Argument inherits Expression variants)
            if let Some(expr) = arg.as_expression() {
                if let Some((binding, source)) = self.analyze_stub_expression(expr) {
                    let wraps_namespace = source_returns_namespace(&source);
                    // If the type checker is available, verify that return type matches argument type
                    if let Some(checker) = &self.checker_client {
                        if let Some(file_uri) = &self.file_uri {
                            if self.verify_passthrough_types(checker, file_uri, call, expr) {
                                trace!(
                                    wrapper = %wrapper_func,
                                    binding = %binding,
                                    arg_idx,
                                    "Detected passthrough wrapper (type verified via type checker)"
                                );
                                return Some((binding, wrapper_func, wraps_namespace));
                            } else {
                                trace!(
                                    wrapper = %wrapper_func,
                                    binding = %binding,
                                    arg_idx,
                                    "Type verification failed, skipping wrapper detection"
                                );
                                continue;
                            }
                        }
                    }

                    if wraps_namespace {
                        trace!(
                            wrapper = %wrapper_func,
                            binding = %binding,
                            arg_idx,
                            "Skipping namespace wrapper without type verification"
                        );
                        continue;
                    }

                    // Heuristic fallback: if a real stub is passed as argument, assume passthrough.
                    trace!(
                        wrapper = %wrapper_func,
                        binding = %binding,
                        arg_idx,
                        "Detected passthrough wrapper (heuristic, the type checker is unavailable)"
                    );
                    return Some((binding, wrapper_func, wraps_namespace));
                }
            }
        }

        None
    }

    /// Verify that a function call is a passthrough wrapper using type checker queries.
    ///
    /// Returns true if the call expression's type equals the argument's type.
    fn verify_passthrough_types(
        &self,
        checker: &RefCell<TypeCheckerClient>,
        file_uri: &str,
        call: &CallExpression,
        arg_expr: &Expression,
    ) -> bool {
        // Get positions for type queries (0-based line/column for the type checker)
        let (call_line, call_col) = self.source_position.offset_to_position(call.span.start);
        let (arg_line, arg_col) = self
            .source_position
            .offset_to_position(arg_expr.span().start);

        // Convert to 0-based for type checker LSP
        let call_line = call_line.saturating_sub(1);
        let call_col = call_col.saturating_sub(1);
        let arg_line = arg_line.saturating_sub(1);
        let arg_col = arg_col.saturating_sub(1);

        // Query types from the type checker
        let mut client = match checker.try_borrow_mut() {
            Ok(c) => c,
            Err(_) => {
                trace!("Failed to borrow type checker client");
                return false;
            }
        };

        // Get the type of the call expression (the wrapper function call result)
        let call_type = match client.get_type_at_position(file_uri, call_line, call_col) {
            Ok(Some(t)) => t,
            Ok(None) => {
                trace!(
                    line = call_line,
                    col = call_col,
                    "No type info for call expression"
                );
                return false;
            }
            Err(e) => {
                trace!(error = %e, "Failed to get call expression type");
                return false;
            }
        };

        // Get the type of the argument
        let arg_type = match client.get_type_at_position(file_uri, arg_line, arg_col) {
            Ok(Some(t)) => t,
            Ok(None) => {
                trace!(line = arg_line, col = arg_col, "No type info for argument");
                return false;
            }
            Err(e) => {
                trace!(error = %e, "Failed to get argument type");
                return false;
            }
        };

        // Check if types match (exact string equality)
        let types_match = types_are_compatible(&call_type, &arg_type);
        trace!(
            call_type = %call_type,
            arg_type = %arg_type,
            types_match,
            "Passthrough type verification"
        );

        types_match
    }

    /// Extract the function name from a call expression's callee.
    fn get_callee_name(&self, call: &CallExpression) -> Option<String> {
        match &call.callee {
            Expression::Identifier(id) => Some(id.name.to_string()),
            Expression::StaticMemberExpression(member) => Some(member.property.name.to_string()),
            _ => None,
        }
    }

    /// Get the expression from an arrow function body if it's a simple expression.
    fn get_arrow_body_expression<'b>(
        &self,
        arrow: &'b ArrowFunctionExpression,
    ) -> Option<&'b Expression<'b>> {
        // In oxc, FunctionBody always contains statements.
        // For arrow expression bodies like `() => expr`, the body contains
        // a single ExpressionStatement.
        // The `expression` field indicates if it's a concise body.
        if arrow.expression {
            // Concise arrow body: () => expr
            // Body should have a single expression statement
            if arrow.body.statements.len() == 1 {
                if let Statement::ExpressionStatement(expr_stmt) = &arrow.body.statements[0] {
                    return Some(&expr_stmt.expression);
                }
            }
        } else {
            // Block body: () => { return expr; }
            if arrow.body.statements.len() == 1 {
                if let Statement::ReturnStatement(ret) = &arrow.body.statements[0] {
                    return ret.argument.as_ref();
                }
            }
        }
        None
    }

    /// Check if an expression accesses the `env` object.
    ///
    /// Recognizes these patterns:
    /// - `env` - Direct identifier
    /// - `ctx.env` - Property access on context object
    /// - `this.env` - Property access on this
    /// - `*.env` - Any member expression ending in .env
    fn is_env_access(&self, expr: &Expression) -> bool {
        match expr {
            // Direct `env` identifier
            Expression::Identifier(id) if id.name == "env" => true,
            // `ctx.env`, `this.env`, `self.env`, etc.
            Expression::StaticMemberExpression(member) if member.property.name == "env" => true,
            _ => false,
        }
    }

    fn track_discarded_result(&mut self, expression: &Expression) {
        let span = match expression.without_parentheses() {
            Expression::CallExpression(call) => Some(call.span),
            other => awaited_call_span(other),
        };
        self.pending_result_use = span.map(|span| (span, ResultUse::Discarded));
    }

    fn record_call_site(
        &mut self,
        call: &CallExpression,
        binding_name: String,
        ambiguous_bindings: Vec<String>,
        callee_method: String,
        stub_source: StubSource,
    ) {
        let span_start = call.span.start;
        // Dedup so the type-driven and heuristic paths don't record the same call twice.
        if !self
            .recorded
            .insert((span_start, binding_name.clone(), callee_method.clone()))
        {
            return;
        }

        let (line, column) = self.source_position.offset_to_position(span_start);

        trace!(
            file = %self.file_path,
            function = %self.current_function_name(),
            line,
            column,
            binding = %binding_name,
            method = %callee_method,
            "Detected RPC call site"
        );

        let literal_arguments = call
            .arguments
            .iter()
            .map(|argument| match argument {
                Argument::StringLiteral(value) => {
                    Some(ResolvedType::StringLiteral(value.value.to_string()))
                }
                Argument::NumericLiteral(value) => {
                    Some(ResolvedType::NumberLiteral(value.value.to_string()))
                }
                Argument::BooleanLiteral(value) => Some(ResolvedType::BooleanLiteral(value.value)),
                Argument::NullLiteral(_) => Some(ResolvedType::Null),
                _ => None,
            })
            .collect();

        self.call_sites.push(RpcCallSite {
            literal_arguments,
            result_use: self
                .pending_result_use
                .as_ref()
                .filter(|(span, _)| *span == call.span)
                .map(|(_, usage)| usage.clone())
                .unwrap_or_default(),
            incompatibility: None,
            file_path: self.file_path.clone(),
            caller_function: self.current_function_name(),
            line,
            column,
            binding_name,
            ambiguous_bindings,
            callee_method,
            stub_source,
        });
    }

    /// Convert a source byte offset to a 0-based (line, column) for type checker LSP.
    fn zero_based(&self, offset: u32) -> (u32, u32) {
        let (line, col) = self.source_position.offset_to_position(offset);
        (line.saturating_sub(1), col.saturating_sub(1))
    }

    /// Resolve a method call to binding(s) using TypeScript type information.
    ///
    /// Receiver-first: the call is attributed only when the receiver's resolved
    /// type is a *top-level* stub wrapper (`DurableObjectNamespace<I>`,
    /// `DurableObjectStub<I>`, `Service<I>`, `Fetcher<I>`). The RPC interface is
    /// taken from the wrapper's type argument; if that argument is not a known
    /// interface (a branded/structural stub type) the method-token hover's
    /// qualifier is used as a fallback, but only after the receiver has been
    /// confirmed to be a stub. This keeps attribution independent of how the stub
    /// was produced (direct, variable, wrapper, factory) while rejecting plain
    /// objects/locals typed as the interface and `Promise<Stub<I>>` results.
    ///
    /// Returns one entry per candidate binding (see `select_bindings`).
    fn resolve_call_via_type(
        &self,
        member: &StaticMemberExpression,
    ) -> Vec<(String, String, StubSource)> {
        let Some(map) = self.interface_to_binding else {
            return Vec::new();
        };
        let (checker, uri) = match (self.checker_client, &self.file_uri) {
            (Some(client), Some(uri)) => (client, uri),
            _ => return Vec::new(),
        };

        let method_name = member.property.name.to_string();

        // A class calling its own method via `this.method()` is never a
        // cross-binding RPC call; skip before touching the type checker.
        if matches!(member.object, Expression::ThisExpression(_)) {
            return Vec::new();
        }

        let Ok(mut client) = checker.try_borrow_mut() else {
            return Vec::new();
        };

        // Resolve the receiver's type with a single hover. For a call receiver
        // (`getStub(...).method()`) the *result* type is what must be a stub, so
        // hover the callee name token and take its return type; hovering the head
        // token of a chained expression would report the head's type instead
        // (e.g. `stub.getStats().then` hovers `stub`).
        let recv_type = match &member.object {
            Expression::CallExpression(call) => {
                let callee_pos = match &call.callee {
                    Expression::Identifier(id) => Some(id.span.start),
                    Expression::StaticMemberExpression(m) => Some(m.property.span().start),
                    _ => None,
                };
                callee_pos
                    .and_then(|pos| {
                        let (line, col) = self.zero_based(pos);
                        client.get_type_at_position(uri, line, col).ok().flatten()
                    })
                    .map(|sig| return_type_of_signature(&sig).to_string())
            }
            other => {
                let (line, col) = self.zero_based(other.span().start);
                client.get_type_at_position(uri, line, col).ok().flatten()
            }
        };
        let Some(recv_type) = recv_type else {
            return Vec::new();
        };

        // The receiver must itself be a top-level stub wrapper. Anything else
        // (a plain object/local typed as the interface, `Promise<Stub<I>>`,
        // `Stub<I>[]`, ...) is not a binding-backed stub and must not be attributed.
        let wrappers = classify_stub_wrappers(&recv_type);
        if wrappers.is_empty() {
            trace!(
                method = %method_name,
                recv_type = %recv_type,
                "Type-driven resolution: receiver is not a top-level stub wrapper"
            );
            return Vec::new();
        }

        // `get`/`idFromName`/... are namespace intrinsics, not RPC methods. Only
        // exclude them when the receiver is actually a DurableObjectNamespace;
        // on a stub/service/fetcher a method literally named `get` is a valid RPC.
        let is_namespace = wrappers
            .iter()
            .any(|(kind, _)| *kind == WrapperKind::Namespace);
        if is_namespace && is_internal_do_method(&method_name) {
            return Vec::new();
        }

        // Interface = the wrapper's type argument when it is a known interface;
        // otherwise fall back to the method-token qualifier (now that the receiver
        // is a confirmed stub). Multiple distinct known interfaces are ambiguous.
        let mut known: Vec<String> = wrappers
            .iter()
            .map(|(_, iface)| iface.clone())
            .filter(|iface| map.contains_key(iface))
            .collect();
        known.sort();
        known.dedup();

        let rpc_interface = match known.as_slice() {
            [only] => only.clone(),
            [] => {
                let (mline, mcol) = self.zero_based(member.property.span().start);
                let method_hover = client.get_type_at_position(uri, mline, mcol).ok().flatten();
                match method_hover
                    .as_deref()
                    .and_then(|h| parse_method_qualifier(h, &method_name))
                    .filter(|iface| map.contains_key(iface))
                {
                    Some(iface) => iface,
                    None => return Vec::new(),
                }
            }
            _ => return Vec::new(),
        };
        drop(client);

        let Some(bindings) = map.get(&rpc_interface) else {
            return Vec::new();
        };
        let selected = select_bindings(&member.object, bindings);

        selected
            .into_iter()
            .map(|binding| {
                trace!(
                    method = %method_name,
                    rpc_interface = %rpc_interface,
                    binding = %binding,
                    "Resolved RPC call site via type information"
                );
                (
                    binding,
                    method_name.clone(),
                    StubSource::Typed {
                        rpc_interface: rpc_interface.clone(),
                    },
                )
            })
            .collect()
    }

    /// Enter a function scope.
    fn enter_function(&mut self, name: Option<&str>) {
        let func_name = name
            .map(String::from)
            .unwrap_or_else(|| "<anonymous>".to_string());
        if let Some(current) = &self.current_function {
            self.function_stack.push(current.clone());
        }
        self.current_function = Some(func_name);
        // Push a new variable scope for this function
        self.push_scope();
    }

    /// Exit a function scope.
    fn exit_function(&mut self) {
        self.current_function = self.function_stack.pop();
        // Pop the variable scope for this function
        self.pop_scope();
    }

    /// Track a variable that holds a stub reference in the current scope.
    fn track_stub_variable(
        &mut self,
        var_name: &str,
        binding_name: String,
        stub_source: StubSource,
    ) {
        trace!(
            variable = var_name,
            binding = %binding_name,
            "Tracking stub variable"
        );
        // Add to the current (innermost) scope
        if let Some(current_scope) = self.stub_variable_scopes.last_mut() {
            current_scope.insert(
                var_name.to_string(),
                TrackedStub {
                    binding_name: Some(binding_name),
                    stub_source: Some(stub_source),
                    properties: FxHashMap::default(),
                },
            );
        }
    }

    /// Track a variable that holds an object with stub properties.
    fn track_object_variable(&mut self, var_name: &str, tracked: TrackedStub) {
        trace!(
            variable = var_name,
            has_binding = tracked.binding_name.is_some(),
            property_count = tracked.properties.len(),
            "Tracking object variable with properties"
        );
        // Add to the current (innermost) scope
        if let Some(current_scope) = self.stub_variable_scopes.last_mut() {
            current_scope.insert(var_name.to_string(), tracked);
        }
    }

    /// Look up a tracked stub variable by searching from innermost to outermost scope.
    fn lookup_stub_variable(&self, var_name: &str) -> Option<&TrackedStub> {
        // Search from innermost to outermost scope
        for scope in self.stub_variable_scopes.iter().rev() {
            if let Some(tracked) = scope.get(var_name) {
                return Some(tracked);
            }
        }
        None
    }

    /// Push a new variable scope when entering a function.
    fn push_scope(&mut self) {
        self.stub_variable_scopes.push(FxHashMap::default());
        // Clear namespace cache for new scope to avoid cross-scope pollution
        self.namespace_variable_cache.clear();
    }

    /// Pop the current variable scope when exiting a function.
    fn pop_scope(&mut self) {
        if self.stub_variable_scopes.len() > 1 {
            self.stub_variable_scopes.pop();
        }
        // Always keep at least the global scope
    }

    /// Check if a variable is a namespace-like type (DurableObjectNamespace, Fetcher, Service).
    /// Uses type checker queries with caching to avoid redundant queries.
    ///
    /// Returns true if:
    /// - The variable type is DurableObjectNamespace, Fetcher, or Service
    /// - the type checker is unavailable (conservative fallback)
    /// - Type cannot be determined (conservative fallback)
    fn is_namespace_variable(&mut self, variable_name: &str, expr: &Expression) -> bool {
        // Check cache first
        if let Some(&cached) = self.namespace_variable_cache.get(variable_name) {
            trace!(
                variable = variable_name,
                is_namespace = cached,
                "Using cached namespace check"
            );
            return cached;
        }

        // If the type checker is unavailable, be conservative and assume it's a namespace
        let Some(checker) = &self.checker_client else {
            trace!(
                variable = variable_name,
                "No type checker client, assuming namespace"
            );
            self.namespace_variable_cache
                .insert(variable_name.to_string(), true);
            return true;
        };

        let Some(file_uri) = &self.file_uri else {
            trace!(variable = variable_name, "No file URI, assuming namespace");
            self.namespace_variable_cache
                .insert(variable_name.to_string(), true);
            return true;
        };

        // Get position of the variable expression
        let (line, col) = self.source_position.offset_to_position(expr.span().start);
        let line = line.saturating_sub(1); // 0-based for the type checker
        let col = col.saturating_sub(1);

        // Query type from the type checker
        let mut client = match checker.try_borrow_mut() {
            Ok(c) => c,
            Err(_) => {
                trace!(
                    variable = variable_name,
                    "Failed to borrow type checker client"
                );
                self.namespace_variable_cache
                    .insert(variable_name.to_string(), true);
                return true;
            }
        };

        let type_str = match client.get_type_at_position(file_uri, line, col) {
            Ok(Some(t)) => t,
            Ok(None) => {
                trace!(
                    variable = variable_name,
                    line,
                    col,
                    "No type info available, assuming namespace"
                );
                self.namespace_variable_cache
                    .insert(variable_name.to_string(), true);
                return true;
            }
            Err(e) => {
                trace!(
                    variable = variable_name,
                    error = %e,
                    "Failed to get type, assuming namespace"
                );
                self.namespace_variable_cache
                    .insert(variable_name.to_string(), true);
                return true;
            }
        };

        // Check if type is namespace-like
        let is_namespace = is_namespace_like_type(&type_str);

        trace!(
            variable = variable_name,
            type_str = %type_str,
            is_namespace,
            "Type check complete"
        );

        // Cache result
        self.namespace_variable_cache
            .insert(variable_name.to_string(), is_namespace);

        is_namespace
    }
}

impl<'a> Visit<'a> for CallerDetector<'a> {
    fn visit_program(&mut self, program: &Program<'a>) {
        debug!(file = %self.file_path, "Starting caller detection");
        walk::walk_program(self, program);
        debug!(
            file = %self.file_path,
            call_sites = self.call_sites.len(),
            "Caller detection complete"
        );
    }

    fn visit_function(&mut self, func: &Function<'a>, flags: oxc::semantic::ScopeFlags) {
        let name = func.id.as_ref().map(|id| id.name.as_str());
        self.enter_function(name);
        walk::walk_function(self, func, flags);
        self.exit_function();
    }

    fn visit_arrow_function_expression(&mut self, arrow: &ArrowFunctionExpression<'a>) {
        // Arrow functions inherit their parent's function name
        // but we note them as anonymous for tracking
        self.enter_function(None);
        let previous = self.concise_arrow_body;
        if arrow.expression {
            self.concise_arrow_body = arrow.body.statements.first().map(GetSpan::span);
        }
        walk::walk_arrow_function_expression(self, arrow);
        self.concise_arrow_body = previous;
        self.exit_function();
    }

    fn visit_method_definition(&mut self, method: &MethodDefinition<'a>) {
        let method_name = match &method.key {
            PropertyKey::StaticIdentifier(id) => Some(id.name.to_string()),
            PropertyKey::StringLiteral(s) => Some(s.value.to_string()),
            _ => None,
        };

        let has_method_name = method_name.is_some();

        // Set up the method name context BEFORE walking
        // This ensures any nested function calls see the correct context
        if let Some(ref name) = method_name {
            self.enter_function(Some(name));
        }

        // Visit decorators and key manually, then visit the function value
        // This avoids the default walk which would call visit_function
        // and potentially override our context
        for decorator in &method.decorators {
            self.visit_decorator(decorator);
        }
        self.visit_property_key(&method.key);

        // Visit the function body directly - don't call visit_function
        // because that would reset our context
        if let Some(body) = &method.value.body {
            self.visit_function_body(body);
        }

        if has_method_name {
            self.exit_function();
        }
    }

    fn visit_variable_declarator(&mut self, decl: &VariableDeclarator<'a>) {
        // Track variable assignments that resolve to stubs
        if let Some(init) = &decl.init {
            // First try to analyze as a stub expression
            if let Some((binding_name, stub_source)) = self.analyze_stub_expression(init) {
                // Extract variable name
                if let BindingPattern::BindingIdentifier(id) = &decl.id {
                    self.track_stub_variable(&id.name, binding_name, stub_source);
                }
            }
            // Also check for object expressions that contain stubs
            else if let Expression::ObjectExpression(obj) = init {
                if let Some(tracked) = self.analyze_object_expression(obj) {
                    if let BindingPattern::BindingIdentifier(id) = &decl.id {
                        self.track_object_variable(&id.name, tracked);
                    }
                }
            }
        }

        if let (BindingPattern::ObjectPattern(pattern), Some(span)) =
            (&decl.id, decl.init.as_ref().and_then(awaited_call_span))
        {
            self.pending_result_use =
                destructured_fields(pattern).map(|fields| (span, ResultUse::Fields(fields)));
        }
        walk::walk_variable_declarator(self, decl);
    }

    fn visit_static_member_expression(&mut self, member: &StaticMemberExpression<'a>) {
        if let Some(span) = awaited_call_span(&member.object).filter(|_| !member.optional) {
            let fields = vec![member.property.name.to_string()];
            self.pending_result_use = Some((span, ResultUse::Fields(fields)));
        }
        walk::walk_static_member_expression(self, member);
    }

    fn visit_expression_statement(&mut self, statement: &ExpressionStatement<'a>) {
        // Oxc also represents concise arrow returns as expression statements.
        if self.concise_arrow_body != Some(statement.span) {
            self.track_discarded_result(&statement.expression);
        }
        walk::walk_expression_statement(self, statement);
    }

    fn visit_unary_expression(&mut self, unary: &UnaryExpression<'a>) {
        if unary.operator == UnaryOperator::Void {
            self.track_discarded_result(&unary.argument);
        }
        walk::walk_unary_expression(self, unary);
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        let recorded_before = self.recorded.len();

        // Check if this is a method call on a stub
        if let Expression::StaticMemberExpression(member) = &call.callee {
            let method_name = member.property.name.to_string();

            // Try to resolve the object to a stub
            if let Some((binding_name, stub_source)) = self.analyze_stub_expression(&member.object)
            {
                // Determine if we should skip this method call
                let should_skip = match stub_source {
                    // Always skip internal methods on direct env access (e.g., env.BINDING.get())
                    StubSource::DirectEnvAccess => is_internal_do_method(&method_name),

                    // DurableObjectGet means it's called on a stub from get()/getByName()/getExisting()
                    // These are potential RPC methods, so never skip
                    StubSource::DurableObjectGet => false,

                    // For variables: only skip internal methods if it's a namespace variable
                    StubSource::Variable { ref variable_name } => {
                        // OPTIMIZATION: Only query the type checker if it's an internal method
                        if is_internal_do_method(&method_name) {
                            self.is_namespace_variable(variable_name, &member.object)
                        } else {
                            false // Not an internal method, always detect
                        }
                    }

                    // Proxies that return a namespace (e.g. withRegion) skip internal
                    // DO methods like idFromName; stub-returning proxies still detect all calls.
                    StubSource::Proxy {
                        wraps_namespace, ..
                    } => wraps_namespace && is_internal_do_method(&method_name),

                    // Type-driven sources come only from resolve_call_via_type,
                    // not from analyze_stub_expression, so this is unreachable here.
                    StubSource::Typed { .. } => false,
                };

                if !should_skip {
                    self.record_call_site(call, binding_name, Vec::new(), method_name, stub_source);
                }
            }

            // Only pay for a type checker hover on potential RPC calls the heuristic missed.
            if self.recorded.len() == recorded_before
                && self.interface_to_binding.is_some()
                && self
                    .rpc_method_names
                    .is_none_or(|names| names.contains(member.property.name.as_str()))
            {
                let resolved = self.resolve_call_via_type(member);
                let ambiguous_bindings = if resolved.len() > 1 {
                    resolved.iter().map(|(name, _, _)| name.clone()).collect()
                } else {
                    Vec::new()
                };

                for (binding, method, source) in resolved {
                    self.record_call_site(
                        call,
                        binding,
                        ambiguous_bindings.clone(),
                        method,
                        source,
                    );
                }
            }
        }

        self.pending_result_use = None;
        walk::walk_call_expression(self, call);
    }

    fn visit_assignment_expression(&mut self, assign: &AssignmentExpression<'a>) {
        // Track assignments to variables that hold stubs
        if let AssignmentTarget::AssignmentTargetIdentifier(id) = &assign.left {
            if let Some((binding_name, stub_source)) = self.analyze_stub_expression(&assign.right) {
                self.track_stub_variable(&id.name, binding_name, stub_source);
            }
        }

        walk::walk_assignment_expression(self, assign);
    }
}

fn awaited_call_span(expression: &Expression) -> Option<Span> {
    let Expression::AwaitExpression(awaited) = expression.without_parentheses() else {
        return None;
    };
    match awaited.argument.without_parentheses() {
        Expression::CallExpression(call) => Some(call.span),
        _ => None,
    }
}

fn destructured_fields(pattern: &ObjectPattern) -> Option<Vec<String>> {
    if pattern.rest.is_some() || pattern.properties.is_empty() {
        return None;
    }
    pattern
        .properties
        .iter()
        .map(|property| {
            if property.computed || !matches!(property.value, BindingPattern::BindingIdentifier(_))
            {
                return None;
            }
            property.key.static_name().map(|name| name.into_owned())
        })
        .collect()
}

/// True when a stub source represents a DurableObjectNamespace rather than a stub.
/// Used to propagate namespace-ness through passthrough wrappers like `withRegion`.
fn source_returns_namespace(source: &StubSource) -> bool {
    matches!(
        source,
        StubSource::DirectEnvAccess
            | StubSource::Proxy {
                wraps_namespace: true,
                ..
            }
    )
}

/// DurableObjectNamespace methods that return a stub: calls on their result are RPCs, but the
/// getter itself never is (getExisting() is the get() that never creates the object).
fn is_stub_getter(name: &str) -> bool {
    matches!(name, "get" | "getByName" | "getExisting")
}

/// Check if a method name is an internal Durable Object method (not an RPC call).
fn is_internal_do_method(name: &str) -> bool {
    is_stub_getter(name)
        || matches!(
            name,
            "idFromName" | "idFromString" | "newUniqueId" | "jurisdiction"
        )
}

/// Extract base type name from a potentially generic type string.
///
/// Examples:
///   "DurableObjectNamespace" → "DurableObjectNamespace"
///   "DurableObjectNamespace<Env>" → "DurableObjectNamespace"
///   "Fetcher<MyWorker>" → "Fetcher"
fn extract_base_type(type_str: &str) -> &str {
    type_str.split('<').next().unwrap_or(type_str).trim()
}

/// Check if a type string represents a DO namespace or similar binding type.
///
/// Matches:
///   - DurableObjectNamespace (and generic variants like DurableObjectNamespace<Env>)
///   - Fetcher<Class> (CloudFlare Workers RPC)
///   - Service<Class> (CloudFlare Workers RPC)
fn is_namespace_like_type(type_str: &str) -> bool {
    let base_type = extract_base_type(type_str);
    matches!(base_type, "DurableObjectNamespace" | "Fetcher" | "Service")
}

/// A method hover can identify the declaring RPC interface even when the
/// receiver hover omits it, as in `(method) InventoryRpc.reportStock(): void`.
fn parse_method_qualifier(hover: &str, method_name: &str) -> Option<String> {
    let needle = format!(".{}", method_name);
    let idx = hover.find(&needle)?;
    let before = &hover[..idx];
    let ident: String = before
        .chars()
        .rev()
        .take_while(|c| c.is_alphanumeric() || *c == '_' || *c == '$')
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    if ident.is_empty() {
        None
    } else {
        Some(ident)
    }
}

/// A wrapper type that exposes an RPC interface as its first type argument.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WrapperKind {
    Namespace,
    Stub,
    Service,
    Fetcher,
}

fn wrapper_kind(name: &str) -> Option<WrapperKind> {
    match name {
        "DurableObjectNamespace" => Some(WrapperKind::Namespace),
        "DurableObjectStub" => Some(WrapperKind::Stub),
        "Service" => Some(WrapperKind::Service),
        "Fetcher" => Some(WrapperKind::Fetcher),
        _ => None,
    }
}

/// Bracket nesting depth of `prefix`, counting `<`, `[`, `(` as +1 and their
/// closers as -1. A `>` immediately preceded by `=` (an `=>` arrow) is not counted
/// so function types don't skew the depth.
fn bracket_depth(prefix: &str) -> i32 {
    let mut depth = 0i32;
    let mut prev = '\0';
    for c in prefix.chars() {
        match c {
            '<' | '[' | '(' => depth += 1,
            '>' if prev != '=' => depth -= 1,
            ']' | ')' => depth -= 1,
            _ => {}
        }
        prev = c;
    }
    depth
}

/// A union can contain a stub, but a promise or array of stubs is not itself
/// an RPC receiver. Only consider wrappers at the top level.
fn classify_stub_wrappers(type_str: &str) -> Vec<(WrapperKind, String)> {
    let is_ident = |c: char| c.is_alphanumeric() || c == '_' || c == '$';
    let mut found = Vec::new();

    for wrapper in STUB_WRAPPER_TYPES {
        let Some(kind) = wrapper_kind(wrapper) else {
            continue;
        };
        let needle = format!("{}<", wrapper);
        let mut from = 0;
        while let Some(rel) = type_str[from..].find(&needle) {
            let start = from + rel;
            from = start + 1;

            // Require a word boundary before the wrapper name (so `MyService<` does
            // not match `Service<`).
            if start > 0 && type_str[..start].chars().next_back().is_some_and(is_ident) {
                continue;
            }
            // The wrapper must be top-level, not nested inside another generic.
            if bracket_depth(&type_str[..start]) != 0 {
                continue;
            }

            let arg = type_str[start + needle.len()..].trim_start();
            let ident: String = arg.chars().take_while(|c| is_ident(*c)).collect();
            if !ident.is_empty() {
                found.push((kind, ident));
            }
        }
    }
    found
}

/// Choose which binding(s) a resolved RPC interface should be attributed to.
///
/// A single mapped binding is used directly. When an interface maps to several
/// bindings (e.g. `PRIMARY` and `SECONDARY` both typed the same interface), prefer
/// the binding whose identifier appears in the receiver's access path
/// (`env.SECONDARY.get()` -> `SECONDARY`). If that is still ambiguous, emit every
/// candidate (sorted, deduped) so the downstream per-binding compatibility check
/// attributes each call to its own callee instead of an arbitrary first entry.
fn select_bindings(receiver: &Expression, bindings: &[String]) -> Vec<String> {
    if bindings.len() <= 1 {
        return bindings.to_vec();
    }
    let idents = collect_identifiers(receiver);
    let matches: Vec<String> = bindings
        .iter()
        .filter(|b| idents.iter().any(|n| n == *b))
        .cloned()
        .collect();
    if matches.len() == 1 {
        return matches;
    }
    let mut all = bindings.to_vec();
    all.sort();
    all.dedup();
    all
}

/// Collect identifier and member-property names along an expression's *access
/// path* (its member chain and call callees), used to match a receiver against
/// binding names for `select_bindings`.
///
/// Call *arguments* are deliberately not traversed: in
/// `env.PRIMARY.get(env.SECONDARY.idFromName(id)).method()` the receiver's
/// access path is `env.PRIMARY.get`, and `SECONDARY` (referenced only inside the
/// argument) must not widen or skew binding attribution.
fn collect_identifiers(expr: &Expression) -> Vec<String> {
    let mut collector = IdentCollector { names: Vec::new() };
    collector.visit_expression(expr);
    collector.names
}

struct IdentCollector {
    names: Vec<String>,
}

impl<'a> Visit<'a> for IdentCollector {
    fn visit_identifier_reference(&mut self, it: &IdentifierReference<'a>) {
        self.names.push(it.name.to_string());
    }

    fn visit_static_member_expression(&mut self, it: &StaticMemberExpression<'a>) {
        // Binding identifiers appear as member properties (`env.SECONDARY`), not
        // just as bare references, so capture the property name too.
        self.names.push(it.property.name.to_string());
        walk::walk_static_member_expression(self, it);
    }

    fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
        // Only the callee is part of the receiver's access path; skip the
        // argument list so identifiers passed as arguments cannot skew the
        // binding match (see `collect_identifiers` docs).
        self.visit_expression(&it.callee);
    }
}

/// A factory hover describes the whole signature, but only its return type can
/// identify the receiver. Plain type hovers have no signature separator.
fn return_type_of_signature(sig: &str) -> &str {
    match sig.rfind("): ") {
        Some(idx) => sig[idx + 3..].trim(),
        None => sig.trim(),
    }
}

/// Check if two type strings are compatible for passthrough detection.
///
/// Currently uses exact string equality. Types are considered compatible if:
/// - They are exactly equal after trimming whitespace
///
/// Future enhancements could include:
/// - Structural type comparison
/// - Generic type parameter matching
/// - Subtype checking
fn types_are_compatible(type_a: &str, type_b: &str) -> bool {
    let a = type_a.trim();
    let b = type_b.trim();

    if a == b {
        return true;
    }

    false
}

/// Detect callers in a source file.
///
/// # Arguments
/// * `file_path` - Relative path of the file being analyzed
/// * `source` - Source code content
/// * `known_bindings` - Optional list of known binding names from wrangler config
///
/// # Returns
/// Detection result containing all found call sites
pub fn detect_callers(
    file_path: &str,
    source: &str,
    known_bindings: Option<&[String]>,
) -> CallerDetectionResult {
    detect_callers_with_checker(file_path, source, known_bindings, None, None)
}

/// Detect callers in a source file with optional the type checker type verification.
///
/// # Arguments
/// * `file_path` - Relative path of the file being analyzed
/// * `source` - Source code content
/// * `known_bindings` - Optional list of known binding names from wrangler config
/// * `checker_client` - Optional type checker client for type verification
/// * `file_uri` - File URI for type checker queries (required if checker_client is Some)
///
/// # Returns
/// Detection result containing all found call sites
pub fn detect_callers_with_checker(
    file_path: &str,
    source: &str,
    known_bindings: Option<&[String]>,
    checker_client: Option<&RefCell<TypeCheckerClient>>,
    file_uri: Option<String>,
) -> CallerDetectionResult {
    use oxc::allocator::Allocator;
    use oxc::parser::Parser;
    use oxc::span::SourceType;

    let allocator = Allocator::default();
    let source_type = SourceType::from_path(file_path).unwrap_or_default();
    let parser = Parser::new(&allocator, source, source_type);
    let parse_result = parser.parse();

    if parse_result.errors.is_empty() {
        let mut detector = CallerDetector::new(file_path.to_string(), source);
        if let Some(bindings) = known_bindings {
            detector = detector.with_known_bindings(bindings);
        }
        if let (Some(client), Some(uri)) = (checker_client, file_uri) {
            detector = detector.with_checker_client(client, uri);
        }
        detector.visit_program(&parse_result.program);
        detector.into_result()
    } else {
        // Return empty result on parse errors
        CallerDetectionResult::default()
    }
}

/// Detect callers with type-driven resolution enabled.
///
/// Runs the AST heuristic first, then falls back to TypeScript type information
/// (via type checker) for any member call the heuristic could not attribute. The type
/// path maps a call's receiver type to a wrangler binding using
/// `interface_to_binding`.
///
/// `rpc_method_names`, when provided, gates the type-driven path: the type checker is only
/// queried for member calls whose name is in the set (the method names defined by
/// head RPC classes), avoiding a hover for every ordinary member call.
pub fn detect_callers_full(
    file_path: &str,
    source: &str,
    known_bindings: Option<&[String]>,
    checker_client: Option<&RefCell<TypeCheckerClient>>,
    file_uri: Option<String>,
    interface_to_binding: &FxHashMap<String, Vec<String>>,
    rpc_method_names: Option<&FxHashSet<String>>,
) -> CallerDetectionResult {
    use oxc::allocator::Allocator;
    use oxc::parser::Parser;
    use oxc::span::SourceType;

    let allocator = Allocator::default();
    let source_type = SourceType::from_path(file_path).unwrap_or_default();
    let parse_result = Parser::new(&allocator, source, source_type).parse();

    if !parse_result.errors.is_empty() {
        return CallerDetectionResult::default();
    }

    let mut detector = CallerDetector::new(file_path.to_string(), source)
        .with_interface_bindings(interface_to_binding);
    if let Some(bindings) = known_bindings {
        detector = detector.with_known_bindings(bindings);
    }
    if let Some(names) = rpc_method_names {
        detector = detector.with_rpc_method_names(names);
    }
    if let (Some(client), Some(uri)) = (checker_client, file_uri) {
        detector = detector.with_checker_client(client, uri);
    }
    detector.visit_program(&parse_result.program);
    detector.into_result()
}

/// Build a map of RPC interface name -> wrangler binding name(s).
///
/// Scans interface and type-alias declarations for members shaped like
/// `BINDING: DurableObjectNamespace<Iface>` (or DurableObjectStub / Service /
/// Fetcher) and records `Iface -> [BINDING]`. When `known_bindings` is provided,
/// only members whose name is a known binding are recorded.
pub fn build_interface_binding_map(
    files: &[(String, String)],
    known_bindings: Option<&[String]>,
) -> FxHashMap<String, Vec<String>> {
    use oxc::allocator::Allocator;
    use oxc::parser::Parser;
    use oxc::span::SourceType;

    let mut map: FxHashMap<String, Vec<String>> = FxHashMap::default();

    for (path, source) in files {
        let allocator = Allocator::default();
        let source_type = SourceType::from_path(path).unwrap_or_default();
        let parse_result = Parser::new(&allocator, source, source_type).parse();
        if !parse_result.errors.is_empty() {
            continue;
        }
        let mut visitor = BindingDeclVisitor {
            known_bindings,
            map: &mut map,
        };
        visitor.visit_program(&parse_result.program);
    }

    map
}

/// Last identifier segment of a TS type name (`a.b.C` -> `C`).
fn last_type_segment(type_name: &TSTypeName) -> String {
    match type_name {
        TSTypeName::IdentifierReference(id) => id.name.to_string(),
        TSTypeName::QualifiedName(qual) => qual.right.name.to_string(),
        TSTypeName::ThisExpression(_) => "this".to_string(),
    }
}

/// Visitor that collects `interface -> binding` mappings from binding-shaped
/// property signatures in interface and type-alias declarations.
struct BindingDeclVisitor<'m> {
    known_bindings: Option<&'m [String]>,
    map: &'m mut FxHashMap<String, Vec<String>>,
}

impl<'m> BindingDeclVisitor<'m> {
    fn is_known(&self, name: &str) -> bool {
        match self.known_bindings {
            Some(bindings) => bindings.iter().any(|b| b == name),
            None => name.chars().all(|c| c.is_uppercase() || c == '_'),
        }
    }

    fn record_member(&mut self, binding_name: &str, ty: &TSType) {
        if !self.is_known(binding_name) {
            return;
        }
        let TSType::TSTypeReference(tref) = ty else {
            return;
        };
        let wrapper = last_type_segment(&tref.type_name);
        if !STUB_WRAPPER_TYPES.contains(&wrapper.as_str()) {
            return;
        }
        let Some(args) = &tref.type_arguments else {
            return;
        };
        let Some(TSType::TSTypeReference(inner)) = args.params.first() else {
            return;
        };
        let iface = last_type_segment(&inner.type_name);
        let entry = self.map.entry(iface).or_default();
        if !entry.iter().any(|b| b == binding_name) {
            entry.push(binding_name.to_string());
        }
    }

    fn scan_members(&mut self, members: &[TSSignature]) {
        for sig in members {
            if let TSSignature::TSPropertySignature(prop) = sig {
                let name = match &prop.key {
                    PropertyKey::StaticIdentifier(id) => id.name.to_string(),
                    PropertyKey::StringLiteral(s) => s.value.to_string(),
                    _ => continue,
                };
                if let Some(ann) = &prop.type_annotation {
                    self.record_member(&name, &ann.type_annotation);
                }
            }
        }
    }
}

impl<'a, 'm> Visit<'a> for BindingDeclVisitor<'m> {
    fn visit_ts_interface_declaration(&mut self, decl: &TSInterfaceDeclaration<'a>) {
        self.scan_members(&decl.body.body);
        walk::walk_ts_interface_declaration(self, decl);
    }

    fn visit_ts_type_alias_declaration(&mut self, decl: &TSTypeAliasDeclaration<'a>) {
        if let TSType::TSTypeLiteral(literal) = &decl.type_annotation {
            self.scan_members(&literal.members);
        }
        walk::walk_ts_type_alias_declaration(self, decl);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn detect(source: &str) -> CallerDetectionResult {
        detect_callers("test.ts", source, None)
    }

    fn detect_with_bindings(source: &str, bindings: &[String]) -> CallerDetectionResult {
        detect_callers("test.ts", source, Some(bindings))
    }

    #[test]
    fn test_direct_env_access() {
        let source = r#"
            async function handleRequest(env: Env) {
                const result = await env.BACKEND.getUser("123");
                return result;
            }
        "#;

        let result = detect(source);
        assert_eq!(result.call_sites.len(), 1);

        let site = &result.call_sites[0];
        assert_eq!(site.binding_name, "BACKEND");
        assert_eq!(site.callee_method, "getUser");
        assert_eq!(site.caller_function, "handleRequest");
        assert!(matches!(site.stub_source, StubSource::DirectEnvAccess));
    }

    #[test]
    fn test_durable_object_get() {
        let source = r#"
            async function handleRequest(env: Env) {
                const id = env.USER_DO.idFromName("test");
                const result = await env.USER_DO.get(id).updateProfile({ name: "John" });
                return result;
            }
        "#;

        let result = detect(source);
        assert_eq!(result.call_sites.len(), 1);

        let site = &result.call_sites[0];
        assert_eq!(site.binding_name, "USER_DO");
        assert_eq!(site.callee_method, "updateProfile");
        assert!(matches!(site.stub_source, StubSource::DurableObjectGet));
    }

    #[test]
    fn test_variable_assignment() {
        let source = r#"
            async function handleRequest(env: Env) {
                const backend = env.BACKEND;
                const result = await backend.getUser("123");
                return result;
            }
        "#;

        let result = detect(source);
        assert_eq!(result.call_sites.len(), 1);

        let site = &result.call_sites[0];
        assert_eq!(site.binding_name, "BACKEND");
        assert_eq!(site.callee_method, "getUser");
        assert!(matches!(
            &site.stub_source,
            StubSource::Variable { variable_name } if variable_name == "backend"
        ));
    }

    #[test]
    fn test_variable_reassignment() {
        let source = r#"
            async function handleRequest(env: Env) {
                let stub: any;
                stub = env.BACKEND;
                const result = await stub.getUser("123");
                return result;
            }
        "#;

        let result = detect(source);
        assert_eq!(result.call_sites.len(), 1);

        let site = &result.call_sites[0];
        assert_eq!(site.binding_name, "BACKEND");
        assert_eq!(site.callee_method, "getUser");
    }

    #[test]
    fn test_do_namespace_variable() {
        let source = r#"
            async function handleRequest(env: Env) {
                const doNamespace = env.USER_DO;
                const id = doNamespace.idFromName("test");
                const stub = doNamespace.get(id);
                const result = await stub.updateProfile({ name: "John" });
                return result;
            }
        "#;

        let result = detect(source);
        // Should detect the updateProfile call via the variable chain
        assert!(!result.call_sites.is_empty());

        let update_profile = result
            .call_sites
            .iter()
            .find(|s| s.callee_method == "updateProfile");
        assert!(update_profile.is_some());
    }

    #[test]
    fn test_multiple_calls_same_function() {
        let source = r#"
            async function handleRequest(env: Env) {
                const user = await env.BACKEND.getUser("123");
                const posts = await env.BACKEND.getPosts("123");
                return { user, posts };
            }
        "#;

        let result = detect(source);
        assert_eq!(result.call_sites.len(), 2);

        let methods: Vec<_> = result.call_sites.iter().map(|s| &s.callee_method).collect();
        assert!(methods.contains(&&"getUser".to_string()));
        assert!(methods.contains(&&"getPosts".to_string()));
    }

    #[test]
    fn test_ignores_internal_do_methods() {
        let source = r#"
            async function handleRequest(env: Env) {
                const id = env.USER_DO.idFromName("test");
                const stub = env.USER_DO.get(id);
                return stub;
            }
        "#;

        let result = detect(source);
        // Should NOT detect idFromName or get as RPC calls
        assert!(result.call_sites.is_empty());
    }

    #[test]
    fn test_ignores_get_existing_internal_method() {
        // getExisting() is a DO namespace method that never creates the object, so the
        // RPC call is the one on the stub it returns, never getExisting() itself.
        let source = r#"
            async function readStock(ctx: Ctx, itemId: DurableObjectId) {
                const stock = await ctx.env.INVENTORY.getExisting(itemId).getStock(1);
                const stub = ctx.env.INVENTORY.getExisting(itemId);
                return [stock, await stub.listReservations(1)];
            }
        "#;

        let result = detect(source);

        let methods: Vec<&str> = result
            .call_sites
            .iter()
            .map(|s| s.callee_method.as_str())
            .collect();
        assert_eq!(
            methods,
            ["getStock", "listReservations"],
            "Should detect the stub's RPC calls, not getExisting. Found: {:?}",
            result.call_sites
        );
        assert!(result
            .call_sites
            .iter()
            .all(|s| s.binding_name == "INVENTORY"));
    }

    #[test]
    fn test_ignores_get_by_name_internal_method() {
        // Regression test for getByName false positive.
        // getByName() is a DO namespace method (like idFromName, get, etc.)
        // and should NOT be detected as an RPC call.
        let source = r#"
            async function reserveItem(env: Env, order: Order) {
                const inventoryStub = env.INVENTORY.getByName(order.warehouseId);
                const result = await inventoryStub.reserve({
                    warehouseId: order.warehouseId,
                    sku: order.sku,
                });
                return result;
            }
        "#;

        let result = detect(source);

        assert_eq!(
            result.call_sites.len(),
            1,
            "Should only detect reserve, not getByName. Found: {:?}",
            result.call_sites
        );

        let site = &result.call_sites[0];
        assert_eq!(site.binding_name, "INVENTORY");
        assert_eq!(site.callee_method, "reserve");
    }

    #[test]
    fn test_get_by_name_distinguishes_namespace_from_rpc() {
        // Test that getByName is correctly filtered when called on namespace.
        //
        // NOTE: Without a type checker, we cannot distinguish between:
        //   const stub = env.USER_SERVICE.getByName(userId)  // returns a stub
        //   stub.getByName(userName)  // RPC call on the stub
        // vs
        //   const namespace = env.USER_SERVICE  // namespace variable
        //   namespace.getByName(userId)  // namespace method
        //
        // The conservative fallback (without a type checker) assumes variables are namespaces
        // and filters internal methods. This prevents false positives but may miss
        // some legitimate RPC methods with internal-method names.
        //
        // With a type checker, we can type-check and distinguish these cases properly.
        let source = r#"
            class ApiHandler {
                constructor(private env: Env) {}

                async handleRequest(userId: string, userName: string) {
                    // This is the DO namespace method - should be filtered
                    const stub = this.env.USER_SERVICE.getByName(userId);

                    // Without a type checker: also filtered (conservative fallback)
                    // With a type checker: would be detected (can see stub is DurableObjectStub, not namespace)
                    const user = await stub.getByName(userName);

                    return user;
                }
            }
        "#;

        let bindings = vec!["USER_SERVICE".to_string()];
        let result = detect_with_bindings(source, &bindings);

        // Without a type checker, internal methods on variables are conservatively filtered
        assert_eq!(
            result.call_sites.len(),
            0,
            "Without a type checker, internal methods on variables are filtered (conservative). Found: {:?}",
            result.call_sites
        );
    }

    #[test]
    fn test_get_by_name_on_namespace_variable_then_get() {
        // Edge case: namespace stored in variable, then get() called, then getByName() on stub
        // const namespace = this.env.DURABLE_OBJECT
        // namespace.get('a').getByName()
        //
        // The getByName() here is an RPC call on the stub returned by get(),
        // NOT a namespace method, so it should be detected.
        let source = r#"
            class Handler {
                constructor(private env: Env) {}

                async process() {
                    const namespace = this.env.DURABLE_OBJECT;
                    const result = await namespace.get('a').getByName();
                    return result;
                }
            }
        "#;

        let bindings = vec!["DURABLE_OBJECT".to_string()];
        let result = detect_with_bindings(source, &bindings);

        // Should detect the getByName() call as an RPC method
        assert_eq!(
            result.call_sites.len(),
            1,
            "Should detect getByName() on stub from namespace.get(). Found: {:?}",
            result.call_sites
        );

        let site = &result.call_sites[0];
        assert_eq!(site.binding_name, "DURABLE_OBJECT");
        assert_eq!(site.callee_method, "getByName");
    }

    #[test]
    fn test_variable_scope_isolation_across_functions() {
        // Regression: a `stub` variable in one method leaked into a sibling method's
        // same-named parameter, attributing the parameter's calls to the wrong binding.
        let source = r#"
            class StockAuditor {
                constructor(private env: Env) {}

                async auditStock(itemId: DurableObjectId) {
                    const stub = this.env.INVENTORY.get(itemId);
                    await stub.countStock();
                    await stub.reconcile();
                }

                private async auditOrders(stub: any) {
                    await stub.listPendingOrders();
                    await stub.getOrderIds();
                }
            }
        "#;

        let result = detect(source);

        assert_eq!(
            result.call_sites.len(),
            2,
            "Should only detect calls from auditStock, not from the auditOrders parameter. Found: {:?}",
            result.call_sites
        );

        for site in &result.call_sites {
            assert_eq!(
                site.binding_name, "INVENTORY",
                "All detected calls should be from INVENTORY binding. Found call to {} on binding {}",
                site.callee_method, site.binding_name
            );
            assert!(
                site.callee_method == "countStock" || site.callee_method == "reconcile",
                "Should only detect countStock and reconcile methods from auditStock. Found: {}",
                site.callee_method
            );
        }
    }

    #[test]
    fn test_region_wrapper_returns_namespace_not_rpc() {
        // Regression: withRegion(env, env.NS) returns a DurableObjectNamespace.
        // idFromName/idFromString/newUniqueId on its result are internal DO methods, not RPC.
        let source = r#"
            class Handler {
                constructor(private env: Env) {}

                async process(itemId: string) {
                    const stubId = withRegion(this.env, this.env.INVENTORY).idFromName(itemId);
                    const actorId = withRegion(this.env, this.env.INVENTORY).idFromString(itemId);
                    const newId = withRegion(this.env, this.env.INVENTORY).newUniqueId();
                    return stubId;
                }
            }
        "#;

        let bindings = vec!["INVENTORY".to_string()];
        let result = detect_with_bindings(source, &bindings);

        assert_eq!(
            result.call_sites.len(),
            0,
            "withRegion returns a namespace; internal DO methods must not be RPC calls. Found: {:?}",
            result.call_sites
        );
    }

    #[test]
    fn test_region_wrapper_then_get_detects_rpc_on_stub() {
        // The stub obtained from the namespace's get() should still surface its RPC calls,
        // while idFromName on the withRegion() namespace stays filtered.
        let source = r#"
            class Handler {
                constructor(private env: Env) {}

                async process(itemId: string) {
                    const stubId = withRegion(this.env, this.env.INVENTORY).idFromName(itemId);
                    const stub = this.env.INVENTORY.get(stubId);
                    return await stub.getStock();
                }
            }
        "#;

        let bindings = vec!["INVENTORY".to_string()];
        let result = detect_with_bindings(source, &bindings);

        assert_eq!(
            result.call_sites.len(),
            1,
            "Only getStock is an RPC call; idFromName must be filtered. Found: {:?}",
            result.call_sites
        );
        assert_eq!(result.call_sites[0].callee_method, "getStock");
        assert_eq!(result.call_sites[0].binding_name, "INVENTORY");
    }

    #[test]
    fn test_durable_object_id_helper_result_is_not_rpc_stub() {
        let source = r#"
            function objectIdForName(
                env: Env,
                ns: DurableObjectNamespace,
                name: string,
            ): DurableObjectId {
                return ns.idFromName(name);
            }

            async function process(env: Env, name: string) {
                const id = objectIdForName(env, env.INVENTORY, name);
                const text = id.toString();
                const directText = objectIdForName(env, env.INVENTORY, "direct").toString();

                const stub = env.INVENTORY.get(id);
                return await stub.getStock(text, directText);
            }
        "#;

        let bindings = vec!["INVENTORY".to_string()];
        let result = detect_with_bindings(source, &bindings);

        assert_eq!(
            result.call_sites.len(),
            1,
            "DurableObjectId helper results must not be treated as RPC stubs. Found: {:?}",
            result.call_sites
        );
        assert_eq!(result.call_sites[0].binding_name, "INVENTORY");
        assert_eq!(result.call_sites[0].callee_method, "getStock");
    }

    #[test]
    fn test_passthrough_wrapper_on_stub_still_detects_rpc() {
        // Guard against over-filtering: a passthrough wrapper around a real stub
        // (not a namespace) must still surface its non-internal RPC methods.
        let source = r#"
            async function handleRequest(env: Env) {
                const stub = env.USER_DO.get(env.USER_DO.idFromName("a"));
                return await withRetry(stub).updateProfile({ name: "John" });
            }
        "#;

        let bindings = vec!["USER_DO".to_string()];
        let result = detect_with_bindings(source, &bindings);

        let update = result
            .call_sites
            .iter()
            .find(|s| s.callee_method == "updateProfile");
        assert!(
            update.is_some(),
            "Passthrough wrapper around a stub must still detect RPC calls. Found: {:?}",
            result.call_sites
        );
    }

    #[test]
    fn test_parse_method_qualifier_basic() {
        let hover = "(method) InventoryRpc.reportStock(a: { x: number }): Promise<void>";
        assert_eq!(
            parse_method_qualifier(hover, "reportStock").as_deref(),
            Some("InventoryRpc")
        );
    }

    #[test]
    fn test_parse_method_qualifier_generic_method() {
        let hover = "(method) MyRpc.query<T>(sql: string): Promise<T>";
        assert_eq!(
            parse_method_qualifier(hover, "query").as_deref(),
            Some("MyRpc")
        );
    }

    #[test]
    fn test_parse_method_qualifier_no_match() {
        let hover = "const x: number";
        assert_eq!(parse_method_qualifier(hover, "reportStock"), None);
    }

    #[test]
    fn test_classify_stub_wrappers_matches_namespace() {
        assert_eq!(
            classify_stub_wrappers("DurableObjectNamespace<InventoryRpc>"),
            vec![(WrapperKind::Namespace, "InventoryRpc".to_string())]
        );
    }

    #[test]
    fn test_classify_stub_wrappers_matches_stub() {
        assert_eq!(
            classify_stub_wrappers("DurableObjectStub<InventoryRpc>"),
            vec![(WrapperKind::Stub, "InventoryRpc".to_string())]
        );
    }

    #[test]
    fn test_classify_stub_wrappers_rejects_bare_promise() {
        // `Promise<Stats>` is not a stub wrapper at all.
        assert!(classify_stub_wrappers("Promise<Stats>").is_empty());
    }

    #[test]
    fn test_classify_stub_wrappers_rejects_promise_wrapped_stub() {
        // A stub nested inside `Promise<...>` is a promise *of* a stub,
        // not a stub. The wrapper is at bracket depth 1 and must be ignored.
        assert!(classify_stub_wrappers("Promise<DurableObjectStub<InventoryRpc>>").is_empty());
    }

    #[test]
    fn test_classify_stub_wrappers_rejects_array_of_stub() {
        // `Array<DurableObjectStub<T>>` / tuple `[Stub<T>]` are nested
        // (depth 1) and must be ignored.
        assert!(classify_stub_wrappers("Array<DurableObjectStub<InventoryRpc>>").is_empty());
        assert!(classify_stub_wrappers("[DurableObjectStub<InventoryRpc>]").is_empty());
    }

    #[test]
    fn test_classify_stub_wrappers_requires_word_boundary() {
        // `MyService<...>` must not match the `Service<` wrapper.
        assert!(classify_stub_wrappers("MyService<FooRpc>").is_empty());
    }

    #[test]
    fn test_classify_stub_wrappers_returns_each_union_member() {
        // A union naming two distinct interfaces yields one entry per member; the
        // caller resolves ambiguity via access-path preference / per-candidate
        // emission rather than picking an arbitrary first match.
        assert_eq!(
            classify_stub_wrappers("DurableObjectStub<InventoryRpc> | DurableObjectStub<OtherRpc>"),
            vec![
                (WrapperKind::Stub, "InventoryRpc".to_string()),
                (WrapperKind::Stub, "OtherRpc".to_string()),
            ]
        );
    }

    #[test]
    fn test_classify_stub_wrappers_same_interface_twice() {
        // Results are grouped by wrapper kind (the STUB_WRAPPER_TYPES iteration
        // order: Namespace before Stub), not by position in the type string.
        assert_eq!(
            classify_stub_wrappers(
                "DurableObjectStub<InventoryRpc> | DurableObjectNamespace<InventoryRpc>"
            ),
            vec![
                (WrapperKind::Namespace, "InventoryRpc".to_string()),
                (WrapperKind::Stub, "InventoryRpc".to_string()),
            ]
        );
    }

    /// Parse `<receiver>.method()` and hand the receiver expression (the outer
    /// call's `member.object`) to `f`, so `select_bindings` can be tested against
    /// a real AST without exposing allocator lifetimes to the caller.
    fn with_receiver(call_src: &str, f: impl FnOnce(&Expression)) {
        use oxc::allocator::Allocator;
        use oxc::parser::Parser;
        use oxc::span::SourceType;
        let allocator = Allocator::default();
        let ret = Parser::new(&allocator, call_src, SourceType::ts()).parse();
        assert!(ret.errors.is_empty(), "parse errors: {:?}", ret.errors);
        let Some(Statement::ExpressionStatement(es)) = ret.program.body.first() else {
            panic!("expected a single expression statement");
        };
        let Expression::CallExpression(call) = &es.expression else {
            panic!("expected a call expression");
        };
        let Expression::StaticMemberExpression(member) = &call.callee else {
            panic!("expected a static-member callee");
        };
        f(&member.object);
    }

    #[test]
    fn test_select_bindings_single_binding_passthrough() {
        with_receiver("env.PRIMARY.get(id).reportStock();", |recv| {
            assert_eq!(
                select_bindings(recv, &["PRIMARY".to_string()]),
                vec!["PRIMARY".to_string()]
            );
        });
    }

    #[test]
    fn test_select_bindings_prefers_access_path_match() {
        // Two candidate bindings map to the same interface; the one that appears
        // on the receiver's access path (`env.SECONDARY.get`) is chosen.
        with_receiver("env.SECONDARY.get(id).reportStock();", |recv| {
            let bindings = vec!["PRIMARY".to_string(), "SECONDARY".to_string()];
            assert_eq!(
                select_bindings(recv, &bindings),
                vec!["SECONDARY".to_string()]
            );
        });
    }

    #[test]
    fn test_select_bindings_ambiguous_emits_all_candidates() {
        // The receiver's access path names neither candidate, so every candidate
        // is emitted (sorted, deduped) rather than an arbitrary first entry.
        with_receiver("getStub(id).reportStock();", |recv| {
            let bindings = vec!["SECONDARY".to_string(), "PRIMARY".to_string()];
            assert_eq!(
                select_bindings(recv, &bindings),
                vec!["PRIMARY".to_string(), "SECONDARY".to_string()]
            );
        });
    }

    #[test]
    fn test_select_bindings_ignores_argument_identifiers() {
        // `SECONDARY` appears only inside the `.get(...)` argument, not on the
        // receiver's access path, so it must not skew selection toward it.
        with_receiver(
            "env.PRIMARY.get(env.SECONDARY.idFromName(id)).reportStock();",
            |recv| {
                let bindings = vec!["PRIMARY".to_string(), "SECONDARY".to_string()];
                assert_eq!(
                    select_bindings(recv, &bindings),
                    vec!["PRIMARY".to_string()]
                );
            },
        );
    }

    #[test]
    fn test_return_type_of_signature_method() {
        assert_eq!(
            return_type_of_signature("(method) Foo.getStats(): Promise<Stats>"),
            "Promise<Stats>"
        );
    }

    #[test]
    fn test_return_type_of_signature_factory() {
        assert_eq!(
            return_type_of_signature("getStub(build: Factory): DurableObjectStub<InventoryRpc>"),
            "DurableObjectStub<InventoryRpc>"
        );
    }

    #[test]
    fn test_return_type_of_signature_no_separator() {
        assert_eq!(
            return_type_of_signature("DurableObjectStub<InventoryRpc>"),
            "DurableObjectStub<InventoryRpc>"
        );
    }

    #[test]
    fn test_build_interface_binding_map_from_interface() {
        let source = r#"
            interface Env {
                INVENTORY: DurableObjectNamespace<InventoryRpc>;
                BACKEND: Service<BackendRpc>;
                COUNTER: DurableObjectStub<CounterRpc>;
                PLAIN: string;
            }
        "#;
        let files = vec![("env.ts".to_string(), source.to_string())];
        let map = build_interface_binding_map(&files, None);

        assert_eq!(
            map.get("InventoryRpc"),
            Some(&vec!["INVENTORY".to_string()])
        );
        assert_eq!(map.get("BackendRpc"), Some(&vec!["BACKEND".to_string()]));
        assert_eq!(map.get("CounterRpc"), Some(&vec!["COUNTER".to_string()]));
        assert!(!map.contains_key("string"));
    }

    #[test]
    fn test_build_interface_binding_map_from_declaration_file() {
        // The `Env` binding interface commonly lives in a `.d.ts` (e.g. wrangler's
        // `worker-configuration.d.ts`). The map builder must handle a `.d.ts`-named
        // source, since `detect_callers_in_directory` now feeds declaration files
        // into it (the main analysis loop still skips `.d.ts`).
        let source = r#"
            interface Env {
                INVENTORY: DurableObjectNamespace<InventoryRpc>;
                BACKEND: Service<BackendRpc>;
            }
        "#;
        let files = vec![("worker-configuration.d.ts".to_string(), source.to_string())];
        let map = build_interface_binding_map(&files, None);

        assert_eq!(
            map.get("InventoryRpc"),
            Some(&vec!["INVENTORY".to_string()])
        );
        assert_eq!(map.get("BackendRpc"), Some(&vec!["BACKEND".to_string()]));
    }

    #[test]
    fn test_build_interface_binding_map_type_alias() {
        let source = r#"
            type Env = {
                INVENTORY: DurableObjectNamespace<InventoryRpc>;
            };
        "#;
        let files = vec![("env.ts".to_string(), source.to_string())];
        let map = build_interface_binding_map(&files, None);
        assert_eq!(
            map.get("InventoryRpc"),
            Some(&vec!["INVENTORY".to_string()])
        );
    }

    #[test]
    fn test_build_interface_binding_map_respects_known_bindings() {
        let source = r#"
            interface Env {
                INVENTORY: DurableObjectNamespace<InventoryRpc>;
                OTHER: DurableObjectNamespace<OtherRpc>;
            }
        "#;
        let files = vec![("env.ts".to_string(), source.to_string())];
        let bindings = vec!["INVENTORY".to_string()];
        let map = build_interface_binding_map(&files, Some(&bindings));

        assert_eq!(
            map.get("InventoryRpc"),
            Some(&vec!["INVENTORY".to_string()])
        );
        assert!(
            !map.contains_key("OtherRpc"),
            "OTHER is not a known binding and must be excluded"
        );
    }

    #[test]
    fn test_type_driven_detects_wrapped_factory_call() {
        // The factory hides the binding from the AST heuristic. Branding the stub
        // keeps its alias visible in tsrs hovers, as in @cloudflare/workers-types.
        let content = r#"
interface InventoryRpc {
    reportStock(a: { units: number }): Promise<void>;
}
type DurableObjectStub<T> = T & { readonly __DURABLE_OBJECT_BRAND: never };
interface DurableObjectNamespace<T> {
    idFromName(name: string): string;
    get(id: string): DurableObjectStub<T>;
}
interface Env {
    INVENTORY: DurableObjectNamespace<InventoryRpc>;
}
declare function withRetry<T extends object>(factory: () => T, opts?: { maxRetries: number }): T;

async function handler(env: Env) {
    const id = env.INVENTORY.idFromName("x");
    const buildStub = () => env.INVENTORY.get(id);
    await withRetry(buildStub, { maxRetries: 0 }).reportStock({ units: 1 });
}
"#;

        let bindings = vec!["INVENTORY".to_string()];

        // Baseline: the AST heuristic alone cannot attribute the wrapped-factory call.
        let heuristic = detect_callers("caller.ts", content, Some(&bindings));
        assert!(
            !heuristic
                .call_sites
                .iter()
                .any(|s| s.callee_method == "reportStock"),
            "Precondition: heuristic should miss the wrapped-factory call, got {:?}",
            heuristic.call_sites
        );

        let mut client = TypeCheckerClient::new(&crate::type_checker::Checker::default()).unwrap();
        let root = "file:///tmp/tenet_type_test";
        let uri = "file:///tmp/tenet_type_test/caller.ts";
        client.initialize(root).unwrap();
        client.open_file(uri, content).unwrap();

        let map = build_interface_binding_map(
            &[("caller.ts".to_string(), content.to_string())],
            Some(&bindings),
        );
        assert_eq!(
            map.get("InventoryRpc"),
            Some(&vec!["INVENTORY".to_string()])
        );

        let client_cell = RefCell::new(client);
        let result = detect_callers_full(
            "caller.ts",
            content,
            Some(&bindings),
            Some(&client_cell),
            Some(uri.to_string()),
            &map,
            None,
        );

        let site = result
            .call_sites
            .iter()
            .find(|s| s.callee_method == "reportStock");
        assert!(
            site.is_some(),
            "Type-driven detection must find the wrapped-factory call. Got: {:?}",
            result.call_sites
        );
        let site = site.unwrap();
        assert_eq!(site.binding_name, "INVENTORY");
        assert!(
            matches!(&site.stub_source, StubSource::Typed { rpc_interface } if rpc_interface == "InventoryRpc"),
            "Expected Typed stub source for InventoryRpc, got {:?}",
            site.stub_source
        );
    }

    #[test]
    fn test_type_driven_ignores_this_self_call() {
        // A `this.method()` self-call is not an RPC call, even though the method's type
        // names the `Inventory` class that maps to the INVENTORY binding.
        let content = r#"
interface DurableObjectNamespace<T> {
    idFromName(name: string): string;
    get(id: string): T;
}
interface Env {
    INVENTORY: DurableObjectNamespace<Inventory>;
}
class Inventory {
    async reportStock(a: { units: number }): Promise<void> {}
    async run(): Promise<void> {
        await this.reportStock({ units: 1 });
    }
}
"#;

        let bindings = vec!["INVENTORY".to_string()];

        let mut client = TypeCheckerClient::new(&crate::type_checker::Checker::default()).unwrap();
        let root = "file:///tmp/tenet_this_test";
        let uri = "file:///tmp/tenet_this_test/self.ts";
        client.initialize(root).unwrap();
        client.open_file(uri, content).unwrap();

        let map = build_interface_binding_map(
            &[("self.ts".to_string(), content.to_string())],
            Some(&bindings),
        );
        assert_eq!(map.get("Inventory"), Some(&vec!["INVENTORY".to_string()]));

        let client_cell = RefCell::new(client);
        let result = detect_callers_full(
            "self.ts",
            content,
            Some(&bindings),
            Some(&client_cell),
            Some(uri.to_string()),
            &map,
            None,
        );

        assert!(
            !result
                .call_sites
                .iter()
                .any(|s| s.callee_method == "reportStock"),
            "`this.reportStock()` self-call must not be attributed to a binding. Got: {:?}",
            result.call_sites
        );
    }

    #[test]
    fn test_type_driven_ignores_local_impl_typed_as_interface() {
        // A local object typed as the RPC interface, not a stub wrapper, must not be
        // attributed even though its method hover names `InventoryRpc` (INVENTORY).
        let content = r#"
interface InventoryRpc {
    reportStock(a: { units: number }): Promise<void>;
}
interface DurableObjectNamespace<T> {
    idFromName(name: string): string;
    get(id: string): T;
}
interface Env {
    INVENTORY: DurableObjectNamespace<InventoryRpc>;
}
class LocalInventory implements InventoryRpc {
    async reportStock(a: { units: number }): Promise<void> {}
}
async function handler(env: Env) {
    const local: InventoryRpc = new LocalInventory();
    await local.reportStock({ units: 1 });
}
"#;

        let bindings = vec!["INVENTORY".to_string()];

        let mut client = TypeCheckerClient::new(&crate::type_checker::Checker::default()).unwrap();
        let root = "file:///tmp/tenet_local_impl_test";
        let uri = "file:///tmp/tenet_local_impl_test/local.ts";
        client.initialize(root).unwrap();
        client.open_file(uri, content).unwrap();

        let map = build_interface_binding_map(
            &[("local.ts".to_string(), content.to_string())],
            Some(&bindings),
        );
        assert_eq!(
            map.get("InventoryRpc"),
            Some(&vec!["INVENTORY".to_string()])
        );

        let client_cell = RefCell::new(client);
        let result = detect_callers_full(
            "local.ts",
            content,
            Some(&bindings),
            Some(&client_cell),
            Some(uri.to_string()),
            &map,
            None,
        );

        assert!(
            !result
                .call_sites
                .iter()
                .any(|s| s.callee_method == "reportStock"),
            "A local impl typed as the interface must not be attributed to a binding. Got: {:?}",
            result.call_sites
        );
    }

    #[test]
    fn test_type_driven_keeps_rpc_method_named_get_on_stub() {
        // `get` is a namespace intrinsic only on a DurableObjectNamespace; on a stub it is
        // a valid RPC, and the wrapped factory leaves only the type path to resolve it.
        let content = r#"
interface CacheRpc {
    get(key: string): Promise<string>;
}
type DurableObjectStub<T> = T & { readonly __DURABLE_OBJECT_BRAND: never };
interface DurableObjectNamespace<T> {
    idFromName(name: string): string;
    get(id: string): DurableObjectStub<T>;
}
interface Env {
    CACHE: DurableObjectNamespace<CacheRpc>;
}
declare function withRetry<T extends object>(factory: () => T): T;

async function handler(env: Env) {
    const id = env.CACHE.idFromName("x");
    const buildStub = () => env.CACHE.get(id);
    await withRetry(buildStub).get("k");
}
"#;

        let bindings = vec!["CACHE".to_string()];

        // Baseline: the AST heuristic alone cannot follow the wrapped factory.
        let heuristic = detect_callers("caller.ts", content, Some(&bindings));
        assert!(
            !heuristic
                .call_sites
                .iter()
                .any(|s| s.callee_method == "get" && s.binding_name == "CACHE"),
            "Precondition: heuristic should miss the wrapped-factory `get`, got {:?}",
            heuristic.call_sites
        );

        let mut client = TypeCheckerClient::new(&crate::type_checker::Checker::default()).unwrap();
        let root = "file:///tmp/tenet_get_method_test";
        let uri = "file:///tmp/tenet_get_method_test/cache.ts";
        client.initialize(root).unwrap();
        client.open_file(uri, content).unwrap();

        let map = build_interface_binding_map(
            &[("cache.ts".to_string(), content.to_string())],
            Some(&bindings),
        );
        assert_eq!(map.get("CacheRpc"), Some(&vec!["CACHE".to_string()]));

        let client_cell = RefCell::new(client);
        let result = detect_callers_full(
            "cache.ts",
            content,
            Some(&bindings),
            Some(&client_cell),
            Some(uri.to_string()),
            &map,
            None,
        );

        let site = result
            .call_sites
            .iter()
            .find(|s| s.callee_method == "get" && s.binding_name == "CACHE");
        assert!(
            site.is_some(),
            "An RPC method named `get` on a stub must be attributed. Got: {:?}",
            result.call_sites
        );
        assert!(
            matches!(&site.unwrap().stub_source, StubSource::Typed { rpc_interface } if rpc_interface == "CacheRpc"),
            "Expected Typed stub source for CacheRpc, got {:?}",
            site.unwrap().stub_source
        );
    }
}
