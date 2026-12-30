//! AST visitor for extracting class definitions and type information.

use crate::assignability::{is_builtin, is_utility_type};
use crate::dts_parser::{import_type_name, negative_literal};
use crate::resolver::{needs_inference, TypeRegistry};
use crate::types::{
    ClassDeclaration, ClassDefinition, ClassKind, EnumDefinition, EnumMember, ExportInfo,
    ExportKind, FunctionSignature, FunctionType, ImportInfo, ImportKind, IndexSignature,
    InterfaceDefinition, MethodSignature, ObjectProperty, ObjectType, OverloadSignature, Parameter,
    ResolvedType, SourceSpan, TupleElement, TypeAliasDefinition, TypeParameter,
};
use oxc::ast::ast::*;
use oxc::ast_visit::walk;
use oxc::ast_visit::Visit;
use oxc::span::{GetSpan, Span};
use oxc::syntax::scope::ScopeFlags;
use rustc_hash::{FxHashMap, FxHashSet};
use std::cell::RefCell;
use tracing::{debug, trace};

/// Helper for converting byte offsets to line/column positions.
/// Pre-computes line start positions for efficient lookups.
struct SourcePosition {
    /// Byte offsets of line starts (index 0 = start of line 0)
    line_starts: Vec<u32>,
}

impl SourcePosition {
    /// Create a new SourcePosition from source text.
    fn new(source: &str) -> Self {
        let mut line_starts = vec![0];
        for (i, ch) in source.char_indices() {
            if ch == '\n' {
                line_starts.push((i + 1) as u32);
            }
        }
        Self { line_starts }
    }

    /// Convert a byte offset to (line, column) where both are 0-based.
    fn offset_to_position(&self, offset: u32) -> (u32, u32) {
        // Binary search for the line containing this offset
        let line = match self.line_starts.binary_search(&offset) {
            Ok(exact) => exact,
            Err(insert_pos) => insert_pos.saturating_sub(1),
        };
        let line_start = self.line_starts[line];
        let column = offset - line_start;
        (line as u32, column)
    }
}

/// Visitor for extracting type information from TypeScript AST.
pub struct TypeExtractor<'a> {
    pub file_path: String,
    pub registry: &'a mut TypeRegistry,
    /// Collected class definitions from this file.
    pub classes: Vec<ClassDefinition>,
    /// Current class being processed (for method collection).
    current_class: Option<ClassBuilder>,
    /// Pending method overloads (declaration followed by implementation).
    pending_overloads: FxHashMap<String, Vec<OverloadSignature>>,
    /// Source position helper for type checker integration (optional).
    source_position: Option<SourcePosition>,
    /// Skip type checker resolution in convert_type (used when we want to resolve at a different position).
    skip_checker_in_convert: bool,
    /// Cycle detection for resolve_type_for_signature (mirrors resolver's `resolving` set).
    signature_resolving: RefCell<FxHashSet<String>>,
    /// Register declared names without collecting classes.
    names_only: bool,
}

struct ClassBuilder {
    name: String,
    extends: ClassKind,
    extends_name: String,
    methods: Vec<MethodSignature>,
}

impl<'a> TypeExtractor<'a> {
    pub fn new(file_path: String, registry: &'a mut TypeRegistry) -> Self {
        Self {
            file_path,
            registry,
            classes: Vec::new(),
            current_class: None,
            pending_overloads: FxHashMap::default(),
            source_position: None,
            skip_checker_in_convert: false,
            signature_resolving: RefCell::new(FxHashSet::default()),
            names_only: false,
        }
    }

    /// Create a TypeExtractor for the first pass, which registers the names a file
    /// declares but not its RPC classes: resolving base classes in every file of a
    /// workspace is slow, and the second pass does it for the files that matter.
    pub fn names_only(file_path: String, registry: &'a mut TypeRegistry) -> Self {
        Self {
            names_only: true,
            ..Self::new(file_path, registry)
        }
    }

    /// Create a new TypeExtractor with source text for position tracking.
    /// This enables type checker integration for complex type resolution.
    pub fn with_source(file_path: String, registry: &'a mut TypeRegistry, source: &str) -> Self {
        Self {
            file_path,
            registry,
            classes: Vec::new(),
            current_class: None,
            pending_overloads: FxHashMap::default(),
            source_position: Some(SourcePosition::new(source)),
            skip_checker_in_convert: false,
            signature_resolving: RefCell::new(FxHashSet::default()),
            names_only: false,
        }
    }

    /// Convert a span to (line, column) position if source position tracking is enabled.
    fn span_to_position(&self, span: Span) -> Option<(u32, u32)> {
        self.source_position
            .as_ref()
            .map(|sp| sp.offset_to_position(span.start))
    }

    /// Convert a span to a SourceSpan (1-based line and column).
    fn span_to_source_span(&self, span: Span) -> Option<SourceSpan> {
        self.span_to_position(span)
            .map(|(line, column)| SourceSpan::new(line + 1, column + 1))
    }

    /// Try to resolve a type reference using the type checker if available.
    /// Returns Some(resolved) if the type checker resolved the type, None otherwise.
    fn try_checker_resolution(
        &self,
        name: &str,
        type_arguments: &[ResolvedType],
        span: Span,
    ) -> Option<ResolvedType> {
        // Skip if we're in a context where we'll resolve at a different position
        if self.skip_checker_in_convert {
            return None;
        }

        // Only try the type checker if we have position tracking enabled
        let (line, character) = self.span_to_position(span)?;

        // Check if registry has the type checker and this type needs resolution
        if !self.registry.has_checker() {
            return None;
        }

        // The comparison evaluates these. The checker shows their generic declaration.
        if is_utility_type(name) {
            return None;
        }

        // Create the base type reference
        let base_type = ResolvedType::TypeReference {
            name: name.to_string(),
            type_arguments: type_arguments.to_vec(),
        };

        // Following declarations keeps every nested name in the file that declares it. The
        // checker shows one level, with names this file cannot always resolve.
        let known = self
            .registry
            .resolve_type_reference(name, type_arguments, &self.file_path);
        let unresolved = matches!(
            &known,
            ResolvedType::TypeReference { name, .. } if !is_utility_type(name) && !is_builtin(name)
        );
        if !unresolved && !known.any(&needs_inference) {
            return None;
        }

        // Use the registry's resolve_type_with_checker method
        let resolved = self.registry.resolve_type_with_checker(
            base_type.clone(),
            &self.file_path,
            line,
            character,
        );

        // If it resolved to something different, return it
        if !matches!(&resolved, ResolvedType::TypeReference { .. }) {
            Some(resolved)
        } else {
            None
        }
    }

    /// Try to resolve a complex type expression at a span position using the type checker.
    /// This is used for indexed access types and utility types that contain
    /// unresolvable external references.
    fn try_checker_resolution_at_span(&self, span: Span) -> Option<ResolvedType> {
        // Skip if we're in a context where we'll resolve at a different position
        if self.skip_checker_in_convert {
            return None;
        }

        // Only try the type checker if we have position tracking and the type checker enabled
        let (line, character) = self.span_to_position(span)?;
        if !self.registry.has_checker() {
            return None;
        }

        // Create a placeholder type reference to trigger type checker resolution
        let placeholder = ResolvedType::TypeReference {
            name: "__complex_type__".to_string(),
            type_arguments: vec![],
        };

        // Use the registry's resolve_type_with_checker method
        let resolved =
            self.registry
                .resolve_type_with_checker(placeholder, &self.file_path, line, character);

        // If it resolved to something concrete (not a type reference), return it
        match &resolved {
            ResolvedType::TypeReference { .. } => None,
            ResolvedType::Named { .. } => Some(resolved),
            _ => Some(resolved),
        }
    }

    /// Check if a type expression is complex (indexed access or utility type)
    /// and contains references that we cannot resolve locally.
    fn is_complex_unresolvable_type(&self, ts_type: &TSType) -> bool {
        match ts_type {
            TSType::TSIndexedAccessType(idx) => {
                self.contains_unresolvable_reference(&idx.object_type)
            }
            TSType::TSArrayType(arr) => self.is_complex_unresolvable_type(&arr.element_type),
            // Type references with utility type names that have unresolvable args
            TSType::TSTypeReference(type_ref) => {
                let name = self.get_type_name(&type_ref.type_name);

                // Handle Array<T> and ReadonlyArray<T> - check if the element type is complex
                if matches!(name.as_str(), "Array" | "ReadonlyArray") {
                    if let Some(args) = &type_ref.type_arguments {
                        return args
                            .params
                            .iter()
                            .any(|arg| self.is_complex_unresolvable_type(arg));
                    }
                    return false;
                }

                // Check if it's a utility type that transforms types
                let is_utility_type = matches!(
                    name.as_str(),
                    "Parameters"
                        | "ReturnType"
                        | "ConstructorParameters"
                        | "InstanceType"
                        | "Lowercase"
                        | "Uppercase"
                        | "Capitalize"
                        | "Uncapitalize"
                        | "Omit"
                        | "Pick"
                        | "Partial"
                        | "Required"
                        | "Readonly"
                        | "Record"
                        | "Extract"
                        | "Exclude"
                        | "NonNullable"
                        | "Awaited"
                );
                // Only use the type checker if it's a utility type with unresolvable arguments
                is_utility_type && self.type_ref_has_unresolvable_args(type_ref)
            }
            _ => false,
        }
    }

    /// Check if a type alias definition needs type checker resolution.
    /// This catches patterns like:
    /// - `z.infer<typeof Schema>` (namespace.method patterns)
    /// - `typeof CONST_VALUE[keyof typeof CONST_VALUE]` (const object types)
    /// - Indexed access on typeof expressions
    /// - Object types containing utility types with external references (e.g., `{ prop: Omit<ExternalType, "key"> }`)
    fn type_alias_needs_checker_resolution(&self, resolved_type: &ResolvedType) -> bool {
        self.type_needs_checker_resolution_recursive(resolved_type)
    }

    /// Recursively check if a type needs type checker resolution.
    fn type_needs_checker_resolution_recursive(&self, resolved_type: &ResolvedType) -> bool {
        match resolved_type {
            // z.infer<...> or other namespace.method patterns
            ResolvedType::TypeReference {
                name,
                type_arguments,
            } => {
                if name.contains('.') || name == "infer" {
                    return true;
                }
                // Check if this is a utility type with external/unresolvable type arguments
                let is_utility_type = matches!(
                    name.as_str(),
                    "Omit"
                        | "Pick"
                        | "Partial"
                        | "Required"
                        | "Readonly"
                        | "Record"
                        | "Extract"
                        | "Exclude"
                        | "NonNullable"
                        | "Parameters"
                        | "ReturnType"
                );
                if is_utility_type {
                    // Check if any type argument is external (not locally defined)
                    for arg in type_arguments {
                        if let ResolvedType::TypeReference { name: arg_name, .. } = arg {
                            let root_name = arg_name.split('.').next().unwrap_or(arg_name);
                            if !self
                                .registry
                                .has_type_definition(root_name, &self.file_path)
                            {
                                return true;
                            }
                        }
                    }
                }
                false
            }
            // typeof CONST[keyof typeof CONST] pattern
            ResolvedType::IndexAccess { object_type, .. } => {
                // If the object type is TypeOf, we need the type checker to resolve it
                matches!(**object_type, ResolvedType::TypeOf(_))
            }
            // typeof X directly
            ResolvedType::TypeOf(_) => true,
            // Check inside object types
            ResolvedType::Object(obj) => {
                for prop in &obj.properties {
                    if self.type_needs_checker_resolution_recursive(&prop.type_) {
                        return true;
                    }
                }
                false
            }
            // Check inside intersections
            ResolvedType::Intersection(types) => types
                .iter()
                .any(|t| self.type_needs_checker_resolution_recursive(t)),
            // Check inside unions
            ResolvedType::Union(types) => types
                .iter()
                .any(|t| self.type_needs_checker_resolution_recursive(t)),
            _ => false,
        }
    }

    /// Check if a TSType contains references that we cannot resolve locally.
    fn contains_unresolvable_reference(&self, ts_type: &TSType) -> bool {
        match ts_type {
            TSType::TSTypeReference(type_ref) => {
                let name = self.get_type_name(&type_ref.type_name);
                // Get the root name (first part before any dots)
                let root_name = name.split('.').next().unwrap_or(&name);

                // Check if this type is resolvable locally
                if !self
                    .registry
                    .has_type_definition(root_name, &self.file_path)
                {
                    // Check if it's imported from an external package
                    if self.is_external_import(root_name) {
                        return true;
                    }
                }

                // Recursively check type arguments
                if let Some(args) = &type_ref.type_arguments {
                    for arg in &args.params {
                        if self.contains_unresolvable_reference(arg) {
                            return true;
                        }
                    }
                }
                false
            }
            TSType::TSIndexedAccessType(idx) => {
                self.contains_unresolvable_reference(&idx.object_type)
                    || self.contains_unresolvable_reference(&idx.index_type)
            }
            TSType::TSArrayType(arr) => self.contains_unresolvable_reference(&arr.element_type),
            TSType::TSUnionType(union) => union
                .types
                .iter()
                .any(|t| self.contains_unresolvable_reference(t)),
            TSType::TSIntersectionType(inter) => inter
                .types
                .iter()
                .any(|t| self.contains_unresolvable_reference(t)),
            TSType::TSTupleType(tuple) => tuple.element_types.iter().any(|elem| match elem {
                TSTupleElement::TSOptionalType(opt) => {
                    self.contains_unresolvable_reference(&opt.type_annotation)
                }
                TSTupleElement::TSRestType(rest) => {
                    self.contains_unresolvable_reference(&rest.type_annotation)
                }
                _ => false,
            }),
            _ => false,
        }
    }

    /// Check if a type reference has type arguments that contain unresolvable references.
    fn type_ref_has_unresolvable_args(&self, type_ref: &TSTypeReference) -> bool {
        if let Some(args) = &type_ref.type_arguments {
            for arg in &args.params {
                if self.contains_unresolvable_reference(arg) {
                    return true;
                }
            }
        }
        false
    }

    /// Check if a name refers to an import from an external package (node_modules).
    fn is_external_import(&self, name: &str) -> bool {
        if let Some(imports) = self.registry.imports.get(&self.file_path) {
            for import in imports {
                if import.imports_name(name) {
                    // Check if the import source is external (doesn't start with . or /)
                    let source = &import.source;
                    if !source.starts_with('.') && !source.starts_with('/') {
                        return true;
                    }
                }
            }
        }
        false
    }

    /// Convert an oxc TSType to our ResolvedType.
    fn convert_type(&self, ts_type: &TSType) -> ResolvedType {
        match ts_type {
            TSType::TSStringKeyword(_) => ResolvedType::String,
            TSType::TSNumberKeyword(_) => ResolvedType::Number,
            TSType::TSBooleanKeyword(_) => ResolvedType::Boolean,
            TSType::TSNullKeyword(_) => ResolvedType::Null,
            TSType::TSUndefinedKeyword(_) => ResolvedType::Undefined,
            TSType::TSVoidKeyword(_) => ResolvedType::Void,
            TSType::TSNeverKeyword(_) => ResolvedType::Never,
            TSType::TSAnyKeyword(_) => ResolvedType::Any,
            TSType::TSUnknownKeyword(_) => ResolvedType::Unknown,
            TSType::TSBigIntKeyword(_) => ResolvedType::BigInt,
            TSType::TSSymbolKeyword(_) => ResolvedType::Symbol,
            TSType::TSThisType(_) => ResolvedType::This,
            TSType::TSObjectKeyword(_) => ResolvedType::Object(Box::new(ObjectType {
                properties: Vec::new(),
                index_signature: None,
                call_signatures: Vec::new(),
                construct_signatures: Vec::new(),
            })),

            TSType::TSArrayType(arr) => {
                ResolvedType::Array(Box::new(self.convert_type(&arr.element_type)))
            }

            TSType::TSTupleType(tuple) => {
                let elements = tuple
                    .element_types
                    .iter()
                    .map(|elem| self.convert_tuple_element(elem))
                    .collect();
                ResolvedType::Tuple(elements)
            }

            TSType::TSUnionType(union) => {
                let types = union.types.iter().map(|t| self.convert_type(t)).collect();
                ResolvedType::Union(types)
            }

            TSType::TSIntersectionType(intersection) => {
                let types = intersection
                    .types
                    .iter()
                    .map(|t| self.convert_type(t))
                    .collect();
                ResolvedType::Intersection(types)
            }

            TSType::TSTypeLiteral(literal) => {
                let mut properties = Vec::new();
                let mut index_signature = None;
                let mut call_signatures = Vec::new();
                let mut construct_signatures = Vec::new();

                for member in &literal.members {
                    match member {
                        TSSignature::TSPropertySignature(prop) => {
                            if let Some(obj_prop) = self.convert_property_signature(prop) {
                                properties.push(obj_prop);
                            }
                        }
                        TSSignature::TSIndexSignature(idx) => {
                            index_signature = Some(Box::new(self.convert_index_signature(idx)));
                        }
                        TSSignature::TSCallSignatureDeclaration(call) => {
                            call_signatures.push(self.convert_call_signature(call));
                        }
                        TSSignature::TSConstructSignatureDeclaration(ctor) => {
                            construct_signatures.push(self.convert_construct_signature(ctor));
                        }
                        TSSignature::TSMethodSignature(method) => {
                            if let Some(obj_prop) = self.convert_method_to_property(method) {
                                properties.push(obj_prop);
                            }
                        }
                    }
                }

                ResolvedType::Object(Box::new(ObjectType {
                    properties,
                    index_signature,
                    call_signatures,
                    construct_signatures,
                }))
            }

            TSType::TSFunctionType(func) => {
                ResolvedType::Function(Box::new(self.convert_function_type(func)))
            }

            TSType::TSTypeReference(type_ref) => {
                let name = self.get_type_name(&type_ref.type_name);
                let type_arguments: Vec<ResolvedType> = type_ref
                    .type_arguments
                    .as_ref()
                    .map(|params| params.params.iter().map(|t| self.convert_type(t)).collect())
                    .unwrap_or_default();

                // Handle special built-in types
                match name.as_str() {
                    "Promise" => {
                        let inner = type_arguments
                            .first()
                            .cloned()
                            .unwrap_or(ResolvedType::Void);
                        ResolvedType::Promise(Box::new(inner))
                    }
                    "Array" => {
                        let inner = type_arguments
                            .first()
                            .cloned()
                            .unwrap_or(ResolvedType::Unknown);
                        ResolvedType::Array(Box::new(inner))
                    }
                    "ReadonlyArray" => {
                        let inner = type_arguments
                            .first()
                            .cloned()
                            .unwrap_or(ResolvedType::Unknown);
                        ResolvedType::Readonly(Box::new(ResolvedType::Array(Box::new(inner))))
                    }
                    _ => {
                        // Check if this is a utility type with unresolvable args
                        // If so, try type checker resolution at the span position first
                        if self.is_complex_unresolvable_type(ts_type) {
                            if let Some(resolved) =
                                self.try_checker_resolution_at_span(type_ref.span)
                            {
                                trace!("Resolved utility type via type checker");
                                return resolved;
                            }
                        }
                        // Try regular type checker resolution for complex types
                        if let Some(resolved) = self.try_checker_resolution(
                            &name,
                            &type_arguments,
                            rightmost_name(&type_ref.type_name),
                        ) {
                            resolved
                        } else {
                            ResolvedType::TypeReference {
                                name,
                                type_arguments,
                            }
                        }
                    }
                }
            }

            TSType::TSLiteralType(lit) => match &lit.literal {
                TSLiteral::StringLiteral(s) => ResolvedType::StringLiteral(s.value.to_string()),
                TSLiteral::NumericLiteral(n) => ResolvedType::NumberLiteral(n.value.to_string()),
                TSLiteral::BooleanLiteral(b) => ResolvedType::BooleanLiteral(b.value),
                TSLiteral::BigIntLiteral(b) => ResolvedType::NumberLiteral(b.value.to_string()),
                TSLiteral::TemplateLiteral(t) => {
                    let quasis = t.quasis.iter().map(|q| q.value.raw.to_string()).collect();
                    let types = t
                        .expressions
                        .iter()
                        .map(|_e| ResolvedType::Unknown)
                        .collect();
                    ResolvedType::TemplateLiteral { quasis, types }
                }
                TSLiteral::UnaryExpression(unary) => negative_literal(unary),
            },

            TSType::TSConditionalType(cond) => ResolvedType::Conditional {
                check_type: Box::new(self.convert_type(&cond.check_type)),
                extends_type: Box::new(self.convert_type(&cond.extends_type)),
                true_type: Box::new(self.convert_type(&cond.true_type)),
                false_type: Box::new(self.convert_type(&cond.false_type)),
            },

            TSType::TSMappedType(mapped) => {
                let type_parameter = mapped.type_parameter.name.name.to_string();
                let constraint = mapped
                    .type_parameter
                    .constraint
                    .as_ref()
                    .map(|c| self.convert_type(c))
                    .unwrap_or(ResolvedType::Unknown);
                let template_type = mapped
                    .type_annotation
                    .as_ref()
                    .map(|t| self.convert_type(t))
                    .unwrap_or(ResolvedType::Unknown);

                ResolvedType::Mapped {
                    type_parameter,
                    constraint: Box::new(constraint),
                    name_type: mapped
                        .name_type
                        .as_ref()
                        .map(|t| Box::new(self.convert_type(t))),
                    template_type: Box::new(template_type),
                    readonly: mapped
                        .readonly
                        .map(|r| !matches!(r, TSMappedTypeModifierOperator::Minus)),
                    optional: mapped
                        .optional
                        .map(|o| !matches!(o, TSMappedTypeModifierOperator::Minus)),
                }
            }

            TSType::TSIndexedAccessType(idx) => {
                // Check if this indexed access contains unresolvable external references
                // If so, try to resolve it via type checker (beta reduction)
                if self.is_complex_unresolvable_type(ts_type) {
                    if let Some(resolved) = self.try_checker_resolution_at_span(idx.span) {
                        trace!("Resolved indexed access type via type checker");
                        return resolved;
                    }
                }
                // Fall back to structural representation
                ResolvedType::IndexAccess {
                    object_type: Box::new(self.convert_type(&idx.object_type)),
                    index_type: Box::new(self.convert_type(&idx.index_type)),
                }
            }

            TSType::TSTypeOperatorType(op) => match op.operator {
                TSTypeOperatorOperator::Keyof => {
                    ResolvedType::KeyOf(Box::new(self.convert_type(&op.type_annotation)))
                }
                TSTypeOperatorOperator::Readonly => {
                    ResolvedType::Readonly(Box::new(self.convert_type(&op.type_annotation)))
                }
                TSTypeOperatorOperator::Unique => self.convert_type(&op.type_annotation),
            },

            TSType::TSTypeQuery(query) => {
                let base = ResolvedType::TypeOf(self.get_expr_name(&query.expr_name));
                let position = match &query.expr_name {
                    TSTypeQueryExprName::IdentifierReference(id) => Some(id.span),
                    TSTypeQueryExprName::QualifiedName(name) => Some(name.right.span),
                    _ => None,
                };
                match position.and_then(|span| self.span_to_position(span)) {
                    Some((line, character)) if !self.skip_checker_in_convert => self
                        .registry
                        .resolve_type_with_checker(base, &self.file_path, line, character),
                    _ => base,
                }
            }

            TSType::TSInferType(infer) => {
                let name = infer.type_parameter.name.name.to_string();
                ResolvedType::Infer(match &infer.type_parameter.constraint {
                    Some(constraint) => {
                        format!("{name} extends {}", self.convert_type(constraint))
                    }
                    None => name,
                })
            }

            TSType::TSTemplateLiteralType(template) => {
                let quasis = template
                    .quasis
                    .iter()
                    .map(|q| q.value.raw.to_string())
                    .collect();
                let types = template
                    .types
                    .iter()
                    .map(|t| self.convert_type(t))
                    .collect();
                ResolvedType::TemplateLiteral { quasis, types }
            }

            TSType::TSParenthesizedType(paren) => self.convert_type(&paren.type_annotation),

            TSType::TSNamedTupleMember(named) => {
                // Convert the element type from TSTupleElement to TSType
                self.convert_tuple_element(&named.element_type).type_
            }

            TSType::TSImportType(import) => {
                // import("module").Type
                ResolvedType::TypeReference {
                    name: import_type_name(import),
                    type_arguments: import
                        .type_arguments
                        .as_ref()
                        .map(|args| args.params.iter().map(|t| self.convert_type(t)).collect())
                        .unwrap_or_default(),
                }
            }

            TSType::TSConstructorType(ctor) => {
                let func_type = FunctionType {
                    type_parameters: ctor
                        .type_parameters
                        .as_ref()
                        .map(|params| self.convert_type_parameters(params))
                        .unwrap_or_default(),
                    parameters: self.convert_formal_parameters(&ctor.params),
                    return_type: Some(Box::new(
                        self.convert_type(&ctor.return_type.type_annotation),
                    )),
                };
                ResolvedType::Function(Box::new(func_type))
            }

            TSType::TSTypePredicate(_) => {
                // Type predicates like `x is string` - treat as boolean
                ResolvedType::Boolean
            }

            TSType::TSIntrinsicKeyword(_) => {
                // Intrinsic type (used internally by TS)
                ResolvedType::Unknown
            }

            _ => ResolvedType::Unknown,
        }
    }

    fn convert_tuple_element(&self, elem: &TSTupleElement) -> TupleElement {
        match elem {
            TSTupleElement::TSOptionalType(opt) => TupleElement {
                type_: self.convert_type(&opt.type_annotation),
                optional: true,
                rest: false,
                label: None,
            },
            TSTupleElement::TSRestType(rest) => TupleElement {
                type_: self.convert_type(&rest.type_annotation),
                optional: false,
                rest: true,
                label: None,
            },
            TSTupleElement::TSNamedTupleMember(named) => {
                // Recursively convert the element type
                let inner = self.convert_tuple_element(&named.element_type);
                TupleElement {
                    type_: inner.type_,
                    optional: named.optional,
                    rest: inner.rest,
                    label: Some(named.label.name.to_string()),
                }
            }
            _ => {
                // Regular type - try to convert as TSType
                if let Some(ts_type) = elem.as_ts_type() {
                    TupleElement {
                        type_: self.convert_type(ts_type),
                        optional: false,
                        rest: false,
                        label: None,
                    }
                } else {
                    TupleElement {
                        type_: ResolvedType::Unknown,
                        optional: false,
                        rest: false,
                        label: None,
                    }
                }
            }
        }
    }

    fn convert_property_signature(&self, prop: &TSPropertySignature) -> Option<ObjectProperty> {
        let (name, key_span) = match &prop.key {
            PropertyKey::StaticIdentifier(id) => (id.name.to_string(), Some(id.span)),
            PropertyKey::StringLiteral(s) => (s.value.to_string(), Some(s.span)),
            PropertyKey::NumericLiteral(n) => (n.value.to_string(), Some(n.span)),
            _ => return None,
        };

        // Check if the type annotation contains a complex utility type that needs type checker resolution
        let type_ = if let Some(ann) = &prop.type_annotation {
            // Check if this is a complex utility type that we can't resolve locally
            if self.is_complex_unresolvable_type(&ann.type_annotation) {
                // Try to resolve via type checker at the property key position
                // The type checker returns the fully evaluated type when hovering on the property name
                if let Some(resolved) = self.try_checker_property_resolution(key_span) {
                    trace!(property = %name, "Resolved property type via type checker at key position");
                    resolved
                } else {
                    // Fall back to structural conversion
                    self.convert_type(&ann.type_annotation)
                }
            } else {
                self.convert_type(&ann.type_annotation)
            }
        } else {
            ResolvedType::Any
        };

        Some(ObjectProperty {
            name,
            type_,
            optional: prop.optional,
            readonly: prop.readonly,
            span: key_span.and_then(|s| self.span_to_source_span(s)),
        })
    }

    /// The type expression may hover as a generic declaration. The property name
    /// instead exposes the result of applying its type arguments.
    fn try_checker_property_resolution(&self, key_span: Option<Span>) -> Option<ResolvedType> {
        let span = key_span?;

        // Skip if the type checker is disabled or we're in skip mode
        if self.skip_checker_in_convert || !self.registry.has_checker() {
            return None;
        }

        let (line, character) = self.span_to_position(span)?;

        // Query the type checker at the property key position
        let content = self.registry.get_file_content(&self.file_path)?;
        let client_ref = self.registry.get_checker_client();
        let mut client = client_ref.borrow_mut();

        let file_uri = self.registry.make_file_uri(&self.file_path).ok()?;

        // Ensure file is open
        if client.open_file(&file_uri, &content).is_err() {
            return None;
        }

        // Query type at property key position
        match client.get_type_at_position(&file_uri, line, character) {
            Ok(Some(type_str)) => {
                trace!(hover_response = %type_str, line, character, "Got type checker hover at property key");
                // Extract type from "(property) Name.prop: Type" format
                if let Some(type_part) = crate::type_checker::extract_type_from_hover(&type_str) {
                    let parsed = crate::type_checker::parse_type_string(type_part);
                    drop(client);
                    let parsed = self
                        .registry
                        .resolve_printed_names(&parsed, &self.file_path);
                    // Only use if we got something concrete
                    if !matches!(
                        parsed,
                        ResolvedType::TypeReference { .. } | ResolvedType::Unknown
                    ) {
                        return Some(parsed);
                    }
                }
            }
            Ok(None) => {
                trace!(line, character, "No hover info at property key position");
            }
            Err(e) => {
                trace!(error = %e, "Type checker property key query failed");
            }
        }

        None
    }

    fn convert_method_to_property(&self, method: &TSMethodSignature) -> Option<ObjectProperty> {
        let (name, key_span) = match &method.key {
            PropertyKey::StaticIdentifier(id) => (id.name.to_string(), Some(id.span)),
            PropertyKey::StringLiteral(s) => (s.value.to_string(), Some(s.span)),
            _ => return None,
        };

        let func_type = FunctionType {
            type_parameters: method
                .type_parameters
                .as_ref()
                .map(|params| self.convert_type_parameters(params))
                .unwrap_or_default(),
            parameters: self.convert_formal_parameters(&method.params),
            return_type: method
                .return_type
                .as_ref()
                .map(|rt| Box::new(self.convert_type(&rt.type_annotation))),
        };

        Some(ObjectProperty {
            name,
            type_: ResolvedType::Function(Box::new(func_type)),
            optional: method.optional,
            readonly: false,
            span: key_span.and_then(|s| self.span_to_source_span(s)),
        })
    }

    fn convert_index_signature(&self, idx: &TSIndexSignature) -> IndexSignature {
        let key_type = idx
            .parameters
            .first()
            .map(|p| &p.type_annotation)
            .map(|ann| self.convert_type(&ann.type_annotation))
            .unwrap_or(ResolvedType::String);

        let value_type = self.convert_type(&idx.type_annotation.type_annotation);

        IndexSignature {
            key_type: Box::new(key_type),
            value_type: Box::new(value_type),
            readonly: idx.readonly,
        }
    }

    fn convert_call_signature(&self, call: &TSCallSignatureDeclaration) -> FunctionType {
        FunctionType {
            type_parameters: call
                .type_parameters
                .as_ref()
                .map(|params| self.convert_type_parameters(params))
                .unwrap_or_default(),
            parameters: self.convert_formal_parameters(&call.params),
            return_type: call
                .return_type
                .as_ref()
                .map(|rt| Box::new(self.convert_type(&rt.type_annotation))),
        }
    }

    fn convert_construct_signature(&self, ctor: &TSConstructSignatureDeclaration) -> FunctionType {
        FunctionType {
            type_parameters: ctor
                .type_parameters
                .as_ref()
                .map(|params| self.convert_type_parameters(params))
                .unwrap_or_default(),
            parameters: self.convert_formal_parameters(&ctor.params),
            return_type: ctor
                .return_type
                .as_ref()
                .map(|rt| Box::new(self.convert_type(&rt.type_annotation))),
        }
    }

    fn convert_function_type(&self, func: &TSFunctionType) -> FunctionType {
        FunctionType {
            type_parameters: func
                .type_parameters
                .as_ref()
                .map(|params| self.convert_type_parameters(params))
                .unwrap_or_default(),
            parameters: self.convert_formal_parameters(&func.params),
            return_type: Some(Box::new(
                self.convert_type(&func.return_type.type_annotation),
            )),
        }
    }

    fn convert_type_parameters(&self, params: &TSTypeParameterDeclaration) -> Vec<TypeParameter> {
        params
            .params
            .iter()
            .map(|p| TypeParameter {
                name: p.name.name.to_string(),
                constraint: p.constraint.as_ref().map(|c| self.convert_type(c)),
                default: p.default.as_ref().map(|d| self.convert_type(d)),
            })
            .collect()
    }

    fn convert_formal_parameters(&self, params: &FormalParameters) -> Vec<Parameter> {
        params
            .items
            .iter()
            .map(|param| {
                let (name, _param_type) = self.extract_param_info(&param.pattern);
                // Type annotation is on the FormalParameter itself in oxc 0.107
                let type_ = param
                    .type_annotation
                    .as_ref()
                    .map(|ann| self.convert_type(&ann.type_annotation))
                    .or_else(|| {
                        // If no type annotation, try to infer from default value
                        param
                            .initializer
                            .as_ref()
                            .and_then(|init| self.infer_type_from_expression(init))
                    });
                // A parameter is optional if:
                // 1. It has the optional flag (e.g., `arg?: type`)
                // 2. It has an initializer/default value (e.g., `arg = defaultValue`)
                let optional = param.optional
                    || param.initializer.is_some()
                    || self.is_pattern_optional(&param.pattern);
                Parameter {
                    name,
                    type_,
                    optional,
                    rest: false,
                    span: self.span_to_source_span(param.span),
                }
            })
            .chain(params.rest.as_ref().map(|rest| {
                let (name, _param_type) = self.extract_param_info(&rest.rest.argument);
                // Type annotation is on the FormalParameterRest itself
                let type_ = rest
                    .type_annotation
                    .as_ref()
                    .map(|ann| self.convert_type(&ann.type_annotation));
                Parameter {
                    name,
                    type_,
                    optional: false,
                    rest: true,
                    span: self.span_to_source_span(rest.span),
                }
            }))
            .collect()
    }

    fn is_pattern_optional(&self, pattern: &BindingPattern) -> bool {
        match pattern {
            BindingPattern::AssignmentPattern(_) => true, // Has default value
            _ => false,
        }
    }

    fn extract_param_info(&self, pattern: &BindingPattern) -> (String, Option<ResolvedType>) {
        match pattern {
            BindingPattern::BindingIdentifier(id) => (id.name.to_string(), None),
            BindingPattern::AssignmentPattern(assign) => self.extract_param_info(&assign.left),
            BindingPattern::ObjectPattern(_) => ("object".to_string(), None),
            BindingPattern::ArrayPattern(_) => ("array".to_string(), None),
        }
    }

    /// Infer type from an expression (used for default parameter values).
    fn infer_type_from_expression(&self, expr: &Expression) -> Option<ResolvedType> {
        match expr {
            Expression::StringLiteral(_) => Some(ResolvedType::String),
            Expression::TemplateLiteral(_) => Some(ResolvedType::String),
            Expression::NumericLiteral(_) => Some(ResolvedType::Number),
            Expression::BooleanLiteral(_) => Some(ResolvedType::Boolean),
            Expression::NullLiteral(_) => Some(ResolvedType::Null),
            Expression::BigIntLiteral(_) => Some(ResolvedType::BigInt),
            Expression::ArrayExpression(_) => {
                // Could try to infer element type, but for now just return unknown[]
                Some(ResolvedType::Array(Box::new(ResolvedType::Unknown)))
            }
            Expression::ObjectExpression(_) => {
                // Could try to infer object shape, but for now just return object
                Some(ResolvedType::TypeReference {
                    name: "object".to_string(),
                    type_arguments: vec![],
                })
            }
            Expression::UnaryExpression(unary) => {
                // Handle negative numbers like -1
                match unary.operator {
                    oxc::ast::ast::UnaryOperator::UnaryNegation
                    | oxc::ast::ast::UnaryOperator::UnaryPlus => {
                        if matches!(unary.argument, Expression::NumericLiteral(_)) {
                            Some(ResolvedType::Number)
                        } else {
                            None
                        }
                    }
                    oxc::ast::ast::UnaryOperator::LogicalNot => Some(ResolvedType::Boolean),
                    _ => None,
                }
            }
            _ => None,
        }
    }

    fn get_type_name(&self, type_name: &TSTypeName) -> String {
        match type_name {
            TSTypeName::IdentifierReference(id) => id.name.to_string(),
            TSTypeName::QualifiedName(qual) => {
                format!("{}.{}", self.get_type_name(&qual.left), qual.right.name)
            }
            TSTypeName::ThisExpression(_) => "this".to_string(),
        }
    }

    fn get_expr_type_name(&self, expr: &Expression) -> String {
        match expr {
            Expression::Identifier(id) => id.name.to_string(),
            Expression::StaticMemberExpression(member) => {
                format!(
                    "{}.{}",
                    self.get_expr_type_name(&member.object),
                    member.property.name
                )
            }
            _ => "unknown".to_string(),
        }
    }

    fn get_expr_name(&self, expr_name: &TSTypeQueryExprName) -> String {
        match expr_name {
            TSTypeQueryExprName::IdentifierReference(id) => id.name.to_string(),
            TSTypeQueryExprName::QualifiedName(qual) => {
                format!("{}.{}", self.get_type_name(&qual.left), qual.right.name)
            }
            TSTypeQueryExprName::TSImportType(import) => {
                format!("import({})", import.source.value)
            }
            TSTypeQueryExprName::ThisExpression(_) => "this".to_string(),
        }
    }

    /// Resolve type references in a type for use in method signatures.
    /// This recursively resolves TypeReference variants while preserving original names
    /// by wrapping resolved types in the Named variant.
    fn resolve_type_for_signature(&self, ty: ResolvedType) -> ResolvedType {
        match ty {
            ResolvedType::TypeReference {
                name,
                type_arguments,
            } => {
                // Break cycles on recursive types (file-qualified to avoid cross-file collisions)
                let resolve_key = format!("{}:{}", self.file_path, name);
                if self.signature_resolving.borrow().contains(&resolve_key) {
                    return ResolvedType::TypeReference {
                        name,
                        type_arguments: type_arguments
                            .into_iter()
                            .map(|arg| self.resolve_type_for_signature(arg))
                            .collect(),
                    };
                }
                self.signature_resolving
                    .borrow_mut()
                    .insert(resolve_key.clone());

                // First resolve any type arguments
                let resolved_args: Vec<ResolvedType> = type_arguments
                    .into_iter()
                    .map(|arg| self.resolve_type_for_signature(arg))
                    .collect();

                // Try to resolve the type reference
                let resolved =
                    self.registry
                        .resolve_type_reference(&name, &resolved_args, &self.file_path);

                // Wrap it in Named unless this is still the same unresolved name
                let unresolved = matches!(
                    &resolved,
                    ResolvedType::TypeReference { name: resolved_name, .. }
                        if *resolved_name == name || is_utility_type(&name)
                );
                let result = if !unresolved {
                    ResolvedType::Named {
                        name: name.clone(),
                        type_arguments: resolved_args,
                        resolved: Box::new(self.resolve_type_for_signature(resolved)),
                    }
                } else {
                    // Still unresolved (e.g., external type), return as-is with resolved args
                    ResolvedType::TypeReference {
                        name: name.clone(),
                        type_arguments: resolved_args,
                    }
                };
                self.signature_resolving.borrow_mut().remove(&resolve_key);
                result
            }
            // Recursively resolve nested types
            ResolvedType::Array(inner) => {
                ResolvedType::Array(Box::new(self.resolve_type_for_signature(*inner)))
            }
            ResolvedType::Promise(inner) => {
                ResolvedType::Promise(Box::new(self.resolve_type_for_signature(*inner)))
            }
            ResolvedType::Union(types) => ResolvedType::Union(
                types
                    .into_iter()
                    .map(|t| self.resolve_type_for_signature(t))
                    .collect(),
            ),
            ResolvedType::Intersection(types) => ResolvedType::Intersection(
                types
                    .into_iter()
                    .map(|t| self.resolve_type_for_signature(t))
                    .collect(),
            ),
            ResolvedType::Tuple(elements) => ResolvedType::Tuple(
                elements
                    .into_iter()
                    .map(|elem| TupleElement {
                        type_: self.resolve_type_for_signature(elem.type_),
                        optional: elem.optional,
                        rest: elem.rest,
                        label: elem.label,
                    })
                    .collect(),
            ),
            ResolvedType::Object(obj) => {
                let obj = *obj;
                ResolvedType::Object(Box::new(ObjectType {
                    properties: obj
                        .properties
                        .into_iter()
                        .map(|prop| ObjectProperty {
                            name: prop.name,
                            type_: self.resolve_type_for_signature(prop.type_),
                            optional: prop.optional,
                            readonly: prop.readonly,
                            span: prop.span,
                        })
                        .collect(),
                    index_signature: obj.index_signature.map(|idx| {
                        let idx = *idx;
                        Box::new(IndexSignature {
                            key_type: Box::new(self.resolve_type_for_signature(*idx.key_type)),
                            value_type: Box::new(self.resolve_type_for_signature(*idx.value_type)),
                            readonly: idx.readonly,
                        })
                    }),
                    call_signatures: obj
                        .call_signatures
                        .into_iter()
                        .map(|sig| self.resolve_function_type_for_signature(sig))
                        .collect(),
                    construct_signatures: obj
                        .construct_signatures
                        .into_iter()
                        .map(|sig| self.resolve_function_type_for_signature(sig))
                        .collect(),
                }))
            }
            ResolvedType::Function(func) => {
                ResolvedType::Function(Box::new(self.resolve_function_type_for_signature(*func)))
            }
            ResolvedType::Readonly(inner) => {
                ResolvedType::Readonly(Box::new(self.resolve_type_for_signature(*inner)))
            }
            ResolvedType::Conditional {
                check_type,
                extends_type,
                true_type,
                false_type,
            } => ResolvedType::Conditional {
                check_type: Box::new(self.resolve_type_for_signature(*check_type)),
                extends_type: Box::new(self.resolve_type_for_signature(*extends_type)),
                true_type: Box::new(self.resolve_type_for_signature(*true_type)),
                false_type: Box::new(self.resolve_type_for_signature(*false_type)),
            },
            ResolvedType::Mapped {
                type_parameter,
                constraint,
                name_type,
                template_type,
                readonly,
                optional,
            } => ResolvedType::Mapped {
                type_parameter,
                constraint: Box::new(self.resolve_type_for_signature(*constraint)),
                name_type: name_type.map(|t| Box::new(self.resolve_type_for_signature(*t))),
                template_type: Box::new(self.resolve_type_for_signature(*template_type)),
                readonly,
                optional,
            },
            ResolvedType::IndexAccess {
                object_type,
                index_type,
            } => ResolvedType::IndexAccess {
                object_type: Box::new(self.resolve_type_for_signature(*object_type)),
                index_type: Box::new(self.resolve_type_for_signature(*index_type)),
            },
            ResolvedType::KeyOf(inner) => {
                ResolvedType::KeyOf(Box::new(self.resolve_type_for_signature(*inner)))
            }
            ResolvedType::Named {
                name,
                type_arguments,
                resolved,
            } => ResolvedType::Named {
                name,
                type_arguments: type_arguments
                    .into_iter()
                    .map(|t| self.resolve_type_for_signature(t))
                    .collect(),
                resolved: Box::new(self.resolve_type_for_signature(*resolved)),
            },
            // Primitives and literals don't need resolution
            _ => ty,
        }
    }

    /// Helper to resolve function types for signatures.
    fn resolve_function_type_for_signature(&self, func: FunctionType) -> FunctionType {
        FunctionType {
            type_parameters: func.type_parameters,
            parameters: func
                .parameters
                .into_iter()
                .map(|p| Parameter {
                    name: p.name,
                    type_: p.type_.map(|t| self.resolve_type_for_signature(t)),
                    optional: p.optional,
                    rest: p.rest,
                    span: p.span,
                })
                .collect(),
            return_type: func
                .return_type
                .map(|t| Box::new(self.resolve_type_for_signature(*t))),
        }
    }

    /// Extract extends clause and check if it's DurableObject or WorkerEntrypoint.
    fn get_class_kind(&self, class: &Class) -> Option<ClassKind> {
        let extends = class.super_class.as_ref()?;

        match extends {
            Expression::Identifier(id) => {
                let name = id.name.to_string();

                // Check if name resolves to DurableObject or WorkerEntrypoint from a valid source
                if let Some((base_class, _source)) =
                    self.registry.resolves_to_base_class(&name, &self.file_path)
                {
                    return match base_class.as_str() {
                        "DurableObject" => Some(ClassKind::DurableObject),
                        "WorkerEntrypoint" => Some(ClassKind::WorkerEntrypoint),
                        _ => None,
                    };
                }

                // No valid source found - don't accept bare names without proper imports
                None
            }
            Expression::StaticMemberExpression(member) => {
                // Handle cases like cf.DurableObject (namespace import)
                let member_name = member.property.name.to_string();

                // Get the namespace (object) name
                if let Expression::Identifier(obj) = &member.object {
                    let namespace = obj.name.to_string();

                    // Check if this namespace.member resolves to a valid base class
                    if let Some((base_class, _source)) = self
                        .registry
                        .resolves_namespace_to_base_class(&namespace, &member_name, &self.file_path)
                    {
                        return match base_class.as_str() {
                            "DurableObject" => Some(ClassKind::DurableObject),
                            "WorkerEntrypoint" => Some(ClassKind::WorkerEntrypoint),
                            _ => None,
                        };
                    }
                }

                None
            }
            extends => {
                let (base_class, _) = class_sources(extends)
                    .iter()
                    .find_map(|name| self.registry.resolves_to_base_class(name, &self.file_path))?;
                ClassKind::from_base_class(&base_class)
            }
        }
    }

    /// Check if a method is public (not private or protected).
    fn is_public_method(&self, method: &MethodDefinition) -> bool {
        // Check for TS private/protected
        if method.accessibility == Some(TSAccessibility::Private)
            || method.accessibility == Some(TSAccessibility::Protected)
        {
            return false;
        }

        // Check for JS private (#method)
        if let PropertyKey::PrivateIdentifier(_) = &method.key {
            return false;
        }

        true
    }

    /// Convert a method definition to a method signature.
    fn convert_method(&self, method: &MethodDefinition) -> Option<MethodSignature> {
        // Skip non-public methods
        if !self.is_public_method(method) {
            return None;
        }

        // Skip constructors
        if method.kind == MethodDefinitionKind::Constructor {
            return None;
        }

        // Skip getters/setters for now
        if method.kind == MethodDefinitionKind::Get || method.kind == MethodDefinitionKind::Set {
            return None;
        }

        let (name, name_span) = match &method.key {
            PropertyKey::StaticIdentifier(id) => (id.name.to_string(), Some(id.span)),
            PropertyKey::StringLiteral(s) => (s.value.to_string(), Some(s.span)),
            _ => return None,
        };

        let func = &method.value;
        let type_parameters = func
            .type_parameters
            .as_ref()
            .map(|params| self.convert_type_parameters(params))
            .unwrap_or_default();

        // Convert parameters and resolve their types
        let parameters: Vec<Parameter> = self
            .convert_formal_parameters(&func.params)
            .into_iter()
            .map(|p| Parameter {
                name: p.name,
                type_: p.type_.map(|t| self.resolve_type_for_signature(t)),
                optional: p.optional,
                rest: p.rest,
                span: p.span,
            })
            .collect();

        // Convert and resolve return type
        // If no explicit return type annotation, try to infer it via type checker
        let return_type = if let Some(rt) = func.return_type.as_ref() {
            // Explicit return type annotation - convert and resolve it
            Some(Box::new(self.resolve_type_for_signature(
                self.convert_type(&rt.type_annotation),
            )))
        } else if self.registry.has_checker() {
            // No explicit return type - try to infer via type checker
            self.infer_return_type_via_checker(name_span)
        } else {
            None
        };

        Some(MethodSignature {
            name,
            is_static: method.r#static,
            is_async: func.r#async,
            type_parameters: type_parameters.clone(),
            overloads: Vec::new(),
            implementation: Some(FunctionSignature {
                type_parameters,
                parameters,
                return_type,
                span: self.span_to_source_span(func.span),
            }),
            span: name_span.and_then(|s| self.span_to_source_span(s)),
        })
    }

    /// Try to infer the return type of a method via type checker hover.
    ///
    /// Queries the type checker at the method name position and extracts the return type
    /// from the hover response (e.g., "(method) Class.method(): ReturnType").
    fn infer_return_type_via_checker(&self, name_span: Option<Span>) -> Option<Box<ResolvedType>> {
        use tracing::{debug, trace};

        let span = name_span?;
        let (line, character) = self.span_to_position(span)?;

        let client_ref = self.registry.get_checker_client();
        let mut client = client_ref.borrow_mut();

        let file_uri = self.registry.make_file_uri(&self.file_path).ok()?;

        // Ensure file is open
        if let Some(content) = self.registry.get_file_content(&self.file_path) {
            if let Err(e) = client.open_file(&file_uri, &content) {
                debug!(error = %e, "Failed to open file in the type checker for return type inference");
                return None;
            }
        } else {
            trace!("No file content available for the type checker return type inference");
            return None;
        }

        // Query type at method name position
        match client.get_type_at_position(&file_uri, line, character) {
            Ok(Some(hover_response)) => {
                trace!(hover = %hover_response, "Got type checker hover for method");
                // Extract return type from method hover
                if let Some(return_type_str) =
                    crate::type_checker::extract_return_type_from_method_hover(&hover_response)
                {
                    let parsed = crate::type_checker::parse_type_string(return_type_str);
                    debug!(
                        return_type = %parsed,
                        "Inferred return type via type checker"
                    );
                    drop(client);
                    let parsed = self
                        .registry
                        .resolve_printed_names(&parsed, &self.file_path);
                    return Some(Box::new(self.resolve_type_for_signature(parsed)));
                }
            }
            Ok(None) => {
                trace!("No hover info from the type checker for method return type");
            }
            Err(e) => {
                debug!(error = %e, "type checker query failed for method return type");
            }
        }

        None
    }

    /// Extract the superclass name from a class declaration.
    fn get_superclass_name(&self, class: &Class) -> Option<String> {
        let extends = class.super_class.as_ref()?;
        match extends {
            Expression::Identifier(id) => Some(id.name.to_string()),
            Expression::StaticMemberExpression(member) => {
                // Handle cases like cloudflare.DurableObject
                Some(member.property.name.to_string())
            }
            // A class a function returns has no name here, only its base class does.
            _ if self.names_only => None,
            extends => self.class_argument(extends).map(|(_, name)| name),
        }
    }

    /// The RPC class a call takes as an argument, by the name it is declared under.
    fn class_argument(&self, expression: &Expression) -> Option<(ClassKind, String)> {
        let Expression::CallExpression(call) = unwrap_casts(expression) else {
            return None;
        };
        call.arguments.iter().find_map(|argument| {
            let Expression::Identifier(id) = unwrap_casts(argument.as_expression()?) else {
                return None;
            };
            let (base_class, _) = self
                .registry
                .resolves_to_base_class(&id.name, &self.file_path)?;
            Some((
                ClassKind::from_base_class(&base_class)?,
                self.registry.imported_name(&id.name, &self.file_path),
            ))
        })
    }

    /// `export const Room = instrument(RoomBase)` deploys `RoomBase`'s methods
    /// under the name bindings refer to, so report it as a subclass.
    fn collect_wrapped_classes(&mut self, program: &Program) {
        let mut exports = FxHashMap::default();
        for statement in &program.body {
            if let Statement::ExportNamedDeclaration(export) = statement {
                if export.source.is_none() && !export.export_kind.is_type() {
                    for specifier in &export.specifiers {
                        exports.insert(specifier.local.name(), specifier.exported.name());
                    }
                }
            }
        }

        for statement in &program.body {
            let (declaration, exported) = match statement {
                Statement::VariableDeclaration(declaration) => (declaration, false),
                Statement::ExportNamedDeclaration(export) => match &export.declaration {
                    Some(Declaration::VariableDeclaration(declaration)) => (declaration, true),
                    _ => continue,
                },
                _ => continue,
            };
            for declarator in &declaration.declarations {
                let (BindingPattern::BindingIdentifier(id), Some(init)) =
                    (&declarator.id, &declarator.init)
                else {
                    continue;
                };
                let name = if exported {
                    Some(id.name)
                } else {
                    exports.get(&id.name).copied()
                };
                if let Some(name) = name {
                    self.push_wrapped_class(&name, id.span, init);
                }
            }
        }
    }

    fn push_wrapped_class(&mut self, name: &str, span: Span, init: &Expression) {
        let Some((kind, extends_name)) = self.class_argument(init) else {
            return;
        };
        // `const Room = instrument(RoomClass)`, with `Room as RoomClass` imported:
        // the declaration already has the exported name.
        if extends_name == name {
            return;
        }
        self.classes.push(ClassDefinition {
            name: name.to_string(),
            file_path: self.file_path.clone(),
            extends: kind,
            extends_name,
            methods: Vec::new(),
            span: self.span_to_source_span(span),
        });
    }
}

fn unwrap_casts<'b, 'a>(expression: &'b Expression<'a>) -> &'b Expression<'a> {
    match expression.without_parentheses() {
        Expression::TSAsExpression(cast) => unwrap_casts(&cast.expression),
        Expression::TSSatisfiesExpression(cast) => unwrap_casts(&cast.expression),
        Expression::TSNonNullExpression(cast) => unwrap_casts(&cast.expression),
        Expression::TSInstantiationExpression(cast) => unwrap_casts(&cast.expression),
        expression => expression,
    }
}

/// Names whose class an expression can evaluate to. A call can return a class
/// its callee declares, or extend or wrap one of its arguments.
fn class_sources(expression: &Expression) -> Vec<String> {
    match unwrap_casts(expression) {
        Expression::Identifier(id) => vec![id.name.to_string()],
        Expression::ClassExpression(class) => class
            .super_class
            .as_ref()
            .map_or_else(Vec::new, class_sources),
        Expression::CallExpression(call) => std::iter::once(&call.callee)
            .chain(
                call.arguments
                    .iter()
                    .filter_map(|argument| argument.as_expression()),
            )
            .filter_map(|expression| match unwrap_casts(expression) {
                Expression::Identifier(id) => Some(id.name.to_string()),
                _ => None,
            })
            .collect(),
        Expression::ArrowFunctionExpression(function) => returned_classes(&function.body),
        Expression::FunctionExpression(function) => function
            .body
            .as_ref()
            .map_or_else(Vec::new, |body| returned_classes(body)),
        _ => Vec::new(),
    }
}

fn returned_classes(body: &FunctionBody) -> Vec<String> {
    #[derive(Default)]
    struct Returns(Vec<String>);

    impl<'a> Visit<'a> for Returns {
        fn visit_return_statement(&mut self, statement: &ReturnStatement<'a>) {
            if let Some(argument) = &statement.argument {
                self.0.extend(class_sources(argument));
            }
        }
        fn visit_function(&mut self, _: &Function<'a>, _: ScopeFlags) {}
        fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'a>) {}
        fn visit_class(&mut self, _: &Class<'a>) {}
    }

    if let [Statement::ExpressionStatement(statement)] = body.statements.as_slice() {
        return class_sources(&statement.expression);
    }
    let mut returns = Returns::default();
    returns.visit_function_body(body);
    returns.0
}

/// Hovering the start of `Rpc.Serializable` would describe the namespace.
fn rightmost_name(name: &TSTypeName) -> Span {
    match name {
        TSTypeName::QualifiedName(name) => name.right.span,
        name => name.span(),
    }
}

impl<'a> Visit<'a> for TypeExtractor<'a> {
    fn visit_function(&mut self, function: &Function<'a>, flags: ScopeFlags) {
        if let (Some(id), Some(body)) = (&function.id, &function.body) {
            self.registry
                .register_class_sources(&self.file_path, &id.name, returned_classes(body));
        }
        walk::walk_function(self, function, flags);
    }

    fn visit_variable_declarator(&mut self, declarator: &VariableDeclarator<'a>) {
        if let (BindingPattern::BindingIdentifier(id), Some(init)) =
            (&declarator.id, &declarator.init)
        {
            self.registry
                .register_class_sources(&self.file_path, &id.name, class_sources(init));
        }
        walk::walk_variable_declarator(self, declarator);
    }

    fn visit_program(&mut self, program: &Program<'a>) {
        walk::walk_program(self, program);
        if !self.names_only {
            self.collect_wrapped_classes(program);
        }
    }

    fn visit_import_declaration(&mut self, decl: &ImportDeclaration<'a>) {
        let source = decl.source.value.to_string();

        if let Some(specifiers) = &decl.specifiers {
            for specifier in specifiers {
                match specifier {
                    ImportDeclarationSpecifier::ImportSpecifier(spec) => {
                        let imported = spec.imported.name().to_string();
                        let local = spec.local.name.to_string();
                        self.registry.register_import(
                            &self.file_path,
                            ImportInfo {
                                source: source.clone(),
                                kind: ImportKind::Named { imported, local },
                            },
                        );
                    }
                    ImportDeclarationSpecifier::ImportDefaultSpecifier(spec) => {
                        self.registry.register_import(
                            &self.file_path,
                            ImportInfo {
                                source: source.clone(),
                                kind: ImportKind::Default {
                                    local: spec.local.name.to_string(),
                                },
                            },
                        );
                    }
                    ImportDeclarationSpecifier::ImportNamespaceSpecifier(spec) => {
                        self.registry.register_import(
                            &self.file_path,
                            ImportInfo {
                                source: source.clone(),
                                kind: ImportKind::Namespace {
                                    local: spec.local.name.to_string(),
                                },
                            },
                        );
                    }
                }
            }
        }
    }

    fn visit_export_named_declaration(&mut self, decl: &ExportNamedDeclaration<'a>) {
        // Handle re-exports
        if let Some(source) = &decl.source {
            for specifier in &decl.specifiers {
                let exported = specifier.exported.name().to_string();
                let original_name = specifier.local.name().to_string();
                self.registry.register_export(
                    &self.file_path,
                    ExportInfo {
                        name: exported,
                        kind: ExportKind::ReExport {
                            source: source.value.to_string(),
                            original_name,
                        },
                    },
                );
            }
        } else {
            // Regular named exports
            for specifier in &decl.specifiers {
                let name = specifier.exported.name().to_string();
                self.registry.register_export(
                    &self.file_path,
                    ExportInfo {
                        name,
                        kind: ExportKind::Named,
                    },
                );
            }
        }

        // Process declarations
        if let Some(declaration) = &decl.declaration {
            self.visit_declaration(declaration);
        }
    }

    fn visit_export_all_declaration(&mut self, decl: &ExportAllDeclaration<'a>) {
        let exported = decl.exported.as_ref().map(|name| name.name().to_string());
        self.registry.register_export(
            &self.file_path,
            ExportInfo {
                name: exported.unwrap_or_else(|| "*".to_string()),
                kind: ExportKind::ReExport {
                    source: decl.source.value.to_string(),
                    original_name: "*".to_string(),
                },
            },
        );
    }

    fn visit_export_default_declaration(&mut self, decl: &ExportDefaultDeclaration<'a>) {
        self.registry.register_export(
            &self.file_path,
            ExportInfo {
                name: "default".to_string(),
                kind: ExportKind::Default,
            },
        );

        // Continue visiting to process the declaration
        walk::walk_export_default_declaration(self, decl);
    }

    fn visit_ts_type_alias_declaration(&mut self, decl: &TSTypeAliasDeclaration<'a>) {
        let name = decl.id.name.to_string();
        let type_parameters = decl
            .type_parameters
            .as_ref()
            .map(|params| self.convert_type_parameters(params))
            .unwrap_or_default();

        // Get source position of the type alias IDENTIFIER for type checker resolution.
        // We query at the identifier (e.g., "User") not the type annotation (e.g., "z.infer<...>")
        // because type checker hover on the identifier gives us the resolved type definition.
        let id_position = self.span_to_position(decl.id.span);

        // Skip type checker resolution in convert_type - we'll resolve at the identifier position instead
        self.skip_checker_in_convert = true;
        // First convert the type using oxc (without type checker resolution)
        let mut resolved_type = self.convert_type(&decl.type_annotation);
        self.skip_checker_in_convert = false;

        // If we have the type checker and position, try to resolve complex types like z.infer, typeof expressions
        if let Some((line, character)) = id_position {
            if self.registry.has_checker() {
                // Check if this looks like it needs type checker resolution
                let needs_resolution = self.type_alias_needs_checker_resolution(&resolved_type);
                if needs_resolution {
                    resolved_type = self.registry.resolve_type_with_checker(
                        resolved_type,
                        &self.file_path,
                        line,
                        character,
                    );
                }
            }
        }

        self.registry.register_type_alias(
            &self.file_path,
            TypeAliasDefinition {
                name,
                type_parameters,
                resolved_type,
                span: id_position
                    .map(|(line, col)| crate::types::SourceSpan::new(line + 1, col + 1)),
            },
        );
    }

    fn visit_ts_interface_declaration(&mut self, decl: &TSInterfaceDeclaration<'a>) {
        let name = decl.id.name.to_string();
        let type_parameters = decl
            .type_parameters
            .as_ref()
            .map(|params| self.convert_type_parameters(params))
            .unwrap_or_default();

        let mut properties = Vec::new();
        let mut index_signature = None;
        let mut call_signatures = Vec::new();
        let mut construct_signatures = Vec::new();

        for member in &decl.body.body {
            match member {
                TSSignature::TSPropertySignature(prop) => {
                    if let Some(obj_prop) = self.convert_property_signature(prop) {
                        properties.push(obj_prop);
                    }
                }
                TSSignature::TSIndexSignature(idx) => {
                    index_signature = Some(Box::new(self.convert_index_signature(idx)));
                }
                TSSignature::TSCallSignatureDeclaration(call) => {
                    call_signatures.push(self.convert_call_signature(call));
                }
                TSSignature::TSConstructSignatureDeclaration(ctor) => {
                    construct_signatures.push(self.convert_construct_signature(ctor));
                }
                TSSignature::TSMethodSignature(method) => {
                    if let Some(obj_prop) = self.convert_method_to_property(method) {
                        properties.push(obj_prop);
                    }
                }
            }
        }

        let extends: Vec<ResolvedType> = decl
            .extends
            .iter()
            .map(|e| {
                let ext_name = self.get_expr_type_name(&e.expression);
                let type_args = e
                    .type_arguments
                    .as_ref()
                    .map(|params| params.params.iter().map(|t| self.convert_type(t)).collect())
                    .unwrap_or_default();
                ResolvedType::TypeReference {
                    name: ext_name,
                    type_arguments: type_args,
                }
            })
            .collect();

        self.registry.register_interface(
            &self.file_path,
            InterfaceDefinition {
                name,
                type_parameters,
                properties,
                index_signature,
                call_signatures,
                construct_signatures,
                extends,
                span: self.span_to_source_span(decl.id.span),
            },
        );
    }

    fn visit_ts_enum_declaration(&mut self, decl: &TSEnumDeclaration<'a>) {
        let name = decl.id.name.to_string();
        let is_const = decl.r#const;

        let members: Vec<EnumMember> = decl
            .body
            .members
            .iter()
            .filter_map(|member| {
                let (member_name, member_span) = match &member.id {
                    TSEnumMemberName::Identifier(id) => (id.name.to_string(), Some(id.span)),
                    TSEnumMemberName::String(s) => (s.value.to_string(), Some(s.span)),
                    TSEnumMemberName::ComputedString(s) => (s.value.to_string(), Some(s.span)),
                    TSEnumMemberName::ComputedTemplateString(_) => return None,
                };

                let value = member.initializer.as_ref().and_then(|init| match init {
                    Expression::StringLiteral(s) => {
                        Some(ResolvedType::StringLiteral(s.value.to_string()))
                    }
                    Expression::NumericLiteral(n) => {
                        Some(ResolvedType::NumberLiteral(n.value.to_string()))
                    }
                    Expression::UnaryExpression(unary) => {
                        if let Expression::NumericLiteral(n) = &unary.argument {
                            let op = match unary.operator {
                                oxc::ast::ast::UnaryOperator::UnaryNegation => "-",
                                oxc::ast::ast::UnaryOperator::UnaryPlus => "+",
                                oxc::ast::ast::UnaryOperator::BitwiseNot => "~",
                                _ => "",
                            };
                            Some(ResolvedType::NumberLiteral(format!("{}{}", op, n.value)))
                        } else {
                            None
                        }
                    }
                    _ => None,
                });

                Some(EnumMember {
                    name: member_name,
                    computed: value.is_none() && member.initializer.is_some(),
                    value,
                    span: member_span.and_then(|s| self.span_to_source_span(s)),
                })
            })
            .collect();

        self.registry.register_enum(
            &self.file_path,
            EnumDefinition {
                name,
                members,
                is_const,
                span: self.span_to_source_span(decl.id.span),
            },
        );
    }

    fn visit_class(&mut self, class: &Class<'a>) {
        let class_name = match &class.id {
            Some(id) => id.name.to_string(),
            None => {
                // Anonymous class - skip
                walk::walk_class(self, class);
                return;
            }
        };

        trace!(class = %class_name, file = %self.file_path, "Visiting class");

        if let Some(extends) = &class.super_class {
            if !matches!(
                extends,
                Expression::Identifier(_) | Expression::StaticMemberExpression(_)
            ) {
                self.registry.register_class_sources(
                    &self.file_path,
                    &class_name,
                    class_sources(extends),
                );
            }
        }

        // Always register the class declaration for transitive inheritance tracking
        let superclass_name = self.get_superclass_name(class);
        self.registry.register_class(
            &self.file_path,
            ClassDeclaration {
                name: class_name.clone(),
                superclass: superclass_name.clone(),
            },
        );

        if self.names_only {
            walk::walk_class(self, class);
            return;
        }

        // Check if this class extends DurableObject or WorkerEntrypoint (directly or transitively)
        let class_kind = match self.get_class_kind(class) {
            Some(kind) => kind,
            None => {
                // Not a class we care about
                trace!(class = %class_name, "Class does not extend DurableObject/WorkerEntrypoint, skipping");
                walk::walk_class(self, class);
                return;
            }
        };

        debug!(class = %class_name, kind = ?class_kind, "Found relevant class");

        // Get the direct parent class name for the extends clause
        let extends_name = superclass_name
            .clone()
            .unwrap_or_else(|| class_kind.to_string());

        // Start collecting methods for this class
        self.current_class = Some(ClassBuilder {
            name: class_name,
            extends: class_kind,
            extends_name,
            methods: Vec::new(),
        });

        // Visit class body
        walk::walk_class(self, class);

        // Finish class and add to list
        if let Some(builder) = self.current_class.take() {
            debug!(
                class = %builder.name,
                method_count = builder.methods.len(),
                "Extracted class with methods"
            );
            // Get span from class identifier if available
            let class_span = class
                .id
                .as_ref()
                .and_then(|id| self.span_to_source_span(id.span));
            self.classes.push(ClassDefinition {
                name: builder.name,
                file_path: self.file_path.clone(),
                extends: builder.extends,
                extends_name: builder.extends_name,
                methods: builder.methods,
                span: class_span,
            });
        }
    }

    fn visit_method_definition(&mut self, method: &MethodDefinition<'a>) {
        if self.current_class.is_some() {
            if let Some(method_sig) = self.convert_method(method) {
                let name = method_sig.name.clone();

                // Check if there are pending overloads for this method
                let overloads = self.pending_overloads.remove(&name).unwrap_or_default();

                // Merge overloads with implementation
                let final_sig = if overloads.is_empty() {
                    method_sig
                } else {
                    MethodSignature {
                        overloads,
                        ..method_sig
                    }
                };

                if let Some(builder) = &mut self.current_class {
                    builder.methods.push(final_sig);
                }
            }
        }
    }

    fn visit_ts_method_signature(&mut self, method: &TSMethodSignature<'a>) {
        // This handles method overload declarations in classes
        if self.current_class.is_some() {
            let (name, name_span) = match &method.key {
                PropertyKey::StaticIdentifier(id) => (id.name.to_string(), Some(id.span)),
                PropertyKey::StringLiteral(s) => (s.value.to_string(), Some(s.span)),
                _ => return,
            };

            let type_parameters = method
                .type_parameters
                .as_ref()
                .map(|params| self.convert_type_parameters(params))
                .unwrap_or_default();

            // Convert parameters and resolve their types
            let parameters: Vec<Parameter> = self
                .convert_formal_parameters(&method.params)
                .into_iter()
                .map(|p| Parameter {
                    name: p.name,
                    type_: p.type_.map(|t| self.resolve_type_for_signature(t)),
                    optional: p.optional,
                    rest: p.rest,
                    span: p.span,
                })
                .collect();

            // Convert and resolve return type
            let return_type = method.return_type.as_ref().map(|rt| {
                Box::new(self.resolve_type_for_signature(self.convert_type(&rt.type_annotation)))
            });

            let overload = OverloadSignature {
                type_parameters,
                parameters,
                return_type,
                span: name_span.and_then(|s| self.span_to_source_span(s)),
            };

            self.pending_overloads
                .entry(name)
                .or_default()
                .push(overload);
        }
    }
}
