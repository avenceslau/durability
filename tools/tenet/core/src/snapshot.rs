use crate::error::TenetError;
use crate::parser::SourcePosition;
use crate::types::{
    ClassDefinition, ClassKind, EnumDefinition, EnumMember, FunctionSignature, InterfaceDefinition,
    MethodSignature, Parameter, ResolvedType, SourceSpan, TypeAliasDefinition, TypeParameter,
};
use oxc::allocator::Allocator;
use oxc::ast::ast::*;
use oxc::ast_visit::Visit;
use oxc::parser::Parser;
use oxc::span::{GetSpan, SourceType, Span};
use std::path::Path;
use tracing::{debug, trace};

/// Complete snapshot data including classes and type definitions.
#[derive(Debug, Clone, Default)]
pub struct SnapshotData {
    pub classes: Vec<ClassDefinition>,
    pub interfaces: Vec<InterfaceDefinition>,
    pub type_aliases: Vec<TypeAliasDefinition>,
    pub enums: Vec<EnumDefinition>,
}

/// Load class definitions from snapshot source content.
pub fn load_snapshot_from_source(
    content: &str,
    path: &Path,
) -> Result<Vec<ClassDefinition>, TenetError> {
    let data = load_snapshot_full_from_source(content, path)?;
    Ok(data.classes)
}

/// Load complete snapshot data from source content.
pub fn load_snapshot_full_from_source(
    content: &str,
    path: &Path,
) -> Result<SnapshotData, TenetError> {
    debug!(path = %path.display(), "Loading snapshot");

    let allocator = Allocator::default();
    let source_type = SourceType::d_ts();

    let parser = Parser::new(&allocator, content, source_type);
    let result = parser.parse();

    if !result.errors.is_empty() {
        let error_msgs: Vec<String> = result.errors.iter().map(|e| e.to_string()).collect();
        return Err(TenetError::internal(format!(
            "Failed to parse snapshot file {}: {}",
            path.display(),
            error_msgs.join("; ")
        )));
    }

    Ok(SnapshotData::from_program(&result.program, path))
}

impl SnapshotData {
    /// Project a validated program onto the snapshot declaration model. This visitor
    /// skips unsupported members and does not resolve references. Source consumers
    /// must validate their supported syntax and check coverage before comparing.
    pub fn from_program(program: &Program<'_>, path: &Path) -> Self {
        // Generated snapshots have no original source locations.
        let positions = (!program.source_type.is_typescript_definition())
            .then(|| SourcePosition::new(program.source_text));
        let mut extractor = SnapshotExtractor {
            snapshot_path: path.to_string_lossy().into_owned(),
            positions,
            data: Self::default(),
            current_class: None,
        };
        extractor.visit_program(program);
        extractor.data
    }
}

struct SnapshotExtractor {
    snapshot_path: String,
    positions: Option<SourcePosition>,
    data: SnapshotData,
    current_class: Option<ClassBuilder>,
}

struct ClassBuilder {
    name: String,
    file_path: String,
    extends: ClassKind,
    extends_name: String,
    methods: Vec<MethodSignature>,
}

impl SnapshotExtractor {
    fn source_span(&self, span: Span) -> Option<SourceSpan> {
        self.positions
            .as_ref()
            .map(|pos| pos.source_span(span.start))
    }

    /// Get the class kind and extends name from the extends clause.
    fn get_class_kind(&self, class: &Class) -> Option<(ClassKind, String)> {
        let extends = class.super_class.as_ref()?;

        match extends {
            Expression::Identifier(id) => {
                let name = id.name.to_string();
                match name.as_str() {
                    "DurableObject" => Some((ClassKind::DurableObject, name)),
                    "WorkerEntrypoint" => Some((ClassKind::WorkerEntrypoint, name)),
                    _ => None,
                }
            }
            Expression::StaticMemberExpression(member) => {
                let name = member.property.name.to_string();
                match name.as_str() {
                    "DurableObject" => Some((ClassKind::DurableObject, name)),
                    "WorkerEntrypoint" => Some((ClassKind::WorkerEntrypoint, name)),
                    _ => None,
                }
            }
            _ => None,
        }
    }

    /// Convert a method definition to a method signature.
    fn convert_method(&self, method: &MethodDefinition) -> Option<MethodSignature> {
        // Skip constructors
        if method.kind == MethodDefinitionKind::Constructor {
            return None;
        }

        // Skip getters/setters
        if method.kind == MethodDefinitionKind::Get || method.kind == MethodDefinitionKind::Set {
            return None;
        }

        let name = match &method.key {
            PropertyKey::StaticIdentifier(id) => id.name.to_string(),
            PropertyKey::StringLiteral(s) => s.value.to_string(),
            _ => return None,
        };

        let func = &method.value;
        let type_parameters = func
            .type_parameters
            .as_ref()
            .map(|params| self.convert_type_parameters(params))
            .unwrap_or_default();

        let parameters = self.convert_formal_parameters(&func.params);

        let return_type = func
            .return_type
            .as_ref()
            .map(|rt| Box::new(self.convert_type(&rt.type_annotation)));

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
                span: self.source_span(func.span),
            }),
            span: self.source_span(method.key.span()),
        })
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
                let name = self.extract_param_name(&param.pattern);
                let type_ = param
                    .type_annotation
                    .as_ref()
                    .map(|ann| self.convert_type(&ann.type_annotation));
                let optional = param.optional || param.initializer.is_some();
                Parameter {
                    name,
                    type_,
                    optional,
                    rest: false,
                    span: self.source_span(param.span),
                }
            })
            .chain(params.rest.as_ref().map(|rest| {
                let name = self.extract_param_name(&rest.rest.argument);
                let type_ = rest
                    .type_annotation
                    .as_ref()
                    .map(|ann| self.convert_type(&ann.type_annotation));
                Parameter {
                    name,
                    type_,
                    optional: false,
                    rest: true,
                    span: self.source_span(rest.span),
                }
            }))
            .collect()
    }

    fn extract_param_name(&self, pattern: &BindingPattern) -> String {
        match pattern {
            BindingPattern::BindingIdentifier(id) => id.name.to_string(),
            BindingPattern::AssignmentPattern(assign) => self.extract_param_name(&assign.left),
            BindingPattern::ObjectPattern(_) => "object".to_string(),
            BindingPattern::ArrayPattern(_) => "array".to_string(),
        }
    }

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
            TSType::TSObjectKeyword(_) => {
                ResolvedType::Object(Box::new(crate::types::ObjectType {
                    properties: Vec::new(),
                    index_signature: None,
                    call_signatures: Vec::new(),
                    construct_signatures: Vec::new(),
                }))
            }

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

                ResolvedType::Object(Box::new(crate::types::ObjectType {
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
                    _ => ResolvedType::TypeReference {
                        name,
                        type_arguments,
                    },
                }
            }

            TSType::TSLiteralType(lit) => match &lit.literal {
                TSLiteral::StringLiteral(s) => ResolvedType::StringLiteral(s.value.to_string()),
                TSLiteral::NumericLiteral(n) => ResolvedType::NumberLiteral(n.value.to_string()),
                TSLiteral::BooleanLiteral(b) => ResolvedType::BooleanLiteral(b.value),
                TSLiteral::BigIntLiteral(b) => ResolvedType::NumberLiteral(b.value.to_string()),
                _ => ResolvedType::Unknown,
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
                    template_type: Box::new(template_type),
                    readonly: mapped
                        .readonly
                        .map(|r| matches!(r, TSMappedTypeModifierOperator::True)),
                    optional: mapped
                        .optional
                        .map(|o| matches!(o, TSMappedTypeModifierOperator::True)),
                }
            }

            TSType::TSIndexedAccessType(idx) => ResolvedType::IndexAccess {
                object_type: Box::new(self.convert_type(&idx.object_type)),
                index_type: Box::new(self.convert_type(&idx.index_type)),
            },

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
                let name = self.get_expr_name(&query.expr_name);
                ResolvedType::TypeOf(name)
            }

            TSType::TSInferType(infer) => {
                ResolvedType::Infer(infer.type_parameter.name.name.to_string())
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

            _ => ResolvedType::Unknown,
        }
    }

    fn convert_tuple_element(&self, elem: &TSTupleElement) -> crate::types::TupleElement {
        match elem {
            TSTupleElement::TSOptionalType(opt) => crate::types::TupleElement {
                type_: self.convert_type(&opt.type_annotation),
                optional: true,
                rest: false,
                label: None,
            },
            TSTupleElement::TSRestType(rest) => crate::types::TupleElement {
                type_: self.convert_type(&rest.type_annotation),
                optional: false,
                rest: true,
                label: None,
            },
            TSTupleElement::TSNamedTupleMember(named) => {
                let inner = self.convert_tuple_element(&named.element_type);
                crate::types::TupleElement {
                    type_: inner.type_,
                    optional: named.optional,
                    rest: inner.rest,
                    label: Some(named.label.name.to_string()),
                }
            }
            _ => {
                if let Some(ts_type) = elem.as_ts_type() {
                    crate::types::TupleElement {
                        type_: self.convert_type(ts_type),
                        optional: false,
                        rest: false,
                        label: None,
                    }
                } else {
                    crate::types::TupleElement {
                        type_: ResolvedType::Unknown,
                        optional: false,
                        rest: false,
                        label: None,
                    }
                }
            }
        }
    }

    fn convert_property_signature(
        &self,
        prop: &TSPropertySignature,
    ) -> Option<crate::types::ObjectProperty> {
        let name = match &prop.key {
            PropertyKey::StaticIdentifier(id) => id.name.to_string(),
            PropertyKey::StringLiteral(s) => s.value.to_string(),
            PropertyKey::NumericLiteral(n) => n.value.to_string(),
            _ => return None,
        };

        let type_ = prop
            .type_annotation
            .as_ref()
            .map(|ann| self.convert_type(&ann.type_annotation))
            .unwrap_or(ResolvedType::Any);

        Some(crate::types::ObjectProperty {
            name,
            type_,
            optional: prop.optional,
            readonly: prop.readonly,
            span: self.source_span(prop.key.span()),
        })
    }

    fn convert_method_to_property(
        &self,
        method: &TSMethodSignature,
    ) -> Option<crate::types::ObjectProperty> {
        let name = match &method.key {
            PropertyKey::StaticIdentifier(id) => id.name.to_string(),
            PropertyKey::StringLiteral(s) => s.value.to_string(),
            _ => return None,
        };

        let func_type = crate::types::FunctionType {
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

        Some(crate::types::ObjectProperty {
            name,
            type_: ResolvedType::Function(Box::new(func_type)),
            optional: method.optional,
            readonly: false,
            span: self.source_span(method.key.span()),
        })
    }

    fn convert_index_signature(&self, idx: &TSIndexSignature) -> crate::types::IndexSignature {
        let key_type = idx
            .parameters
            .first()
            .map(|p| self.convert_type(&p.type_annotation.type_annotation))
            .unwrap_or(ResolvedType::String);

        let value_type = self.convert_type(&idx.type_annotation.type_annotation);

        crate::types::IndexSignature {
            key_type: Box::new(key_type),
            value_type: Box::new(value_type),
            readonly: idx.readonly,
        }
    }

    fn convert_call_signature(
        &self,
        call: &TSCallSignatureDeclaration,
    ) -> crate::types::FunctionType {
        crate::types::FunctionType {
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

    fn convert_construct_signature(
        &self,
        ctor: &TSConstructSignatureDeclaration,
    ) -> crate::types::FunctionType {
        crate::types::FunctionType {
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

    fn convert_function_type(&self, func: &TSFunctionType) -> crate::types::FunctionType {
        crate::types::FunctionType {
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

    fn get_type_name(&self, type_name: &TSTypeName) -> String {
        match type_name {
            TSTypeName::IdentifierReference(id) => id.name.to_string(),
            TSTypeName::QualifiedName(qual) => {
                format!("{}.{}", self.get_type_name(&qual.left), qual.right.name)
            }
            TSTypeName::ThisExpression(_) => "this".to_string(),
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

    /// Helper to extract a name from an Expression (for interface extends clauses)
    fn get_expression_name(&self, expr: &Expression) -> String {
        match expr {
            Expression::Identifier(id) => id.name.to_string(),
            Expression::StaticMemberExpression(member) => {
                format!(
                    "{}.{}",
                    self.get_expression_name(&member.object),
                    member.property.name
                )
            }
            _ => "unknown".to_string(),
        }
    }
}

impl<'a> Visit<'a> for SnapshotExtractor {
    fn visit_class(&mut self, class: &Class<'a>) {
        let Some(id) = &class.id else {
            return;
        };
        let class_name = id.name.to_string();

        trace!(class = %class_name, "Found class in snapshot");

        // Check if this is a DurableObject or WorkerEntrypoint
        let (class_kind, extends_name) = match self.get_class_kind(class) {
            Some((kind, name)) => (kind, name),
            None => return, // Not a class we care about
        };

        let file_path = self.snapshot_path.clone();

        debug!(class = %class_name, kind = ?class_kind, "Processing class from snapshot");

        // Start collecting methods
        self.current_class = Some(ClassBuilder {
            name: class_name,
            file_path,
            extends: class_kind,
            extends_name,
            methods: Vec::new(),
        });

        // Visit class body
        oxc::ast_visit::walk::walk_class(self, class);

        // Finish class
        if let Some(builder) = self.current_class.take() {
            debug!(
                class = %builder.name,
                method_count = builder.methods.len(),
                "Extracted class from snapshot"
            );
            self.data.classes.push(ClassDefinition {
                name: builder.name,
                file_path: builder.file_path,
                extends: builder.extends,
                extends_name: builder.extends_name,
                methods: builder.methods,
                span: self.source_span(id.span),
            });
        }
    }

    fn visit_method_definition(&mut self, method: &MethodDefinition<'a>) {
        if self.current_class.is_some() {
            if let Some(method_sig) = self.convert_method(method) {
                if let Some(builder) = &mut self.current_class {
                    builder.methods.push(method_sig);
                }
            }
        }
    }

    fn visit_ts_interface_declaration(&mut self, decl: &TSInterfaceDeclaration<'a>) {
        let name = decl.id.name.to_string();
        trace!(interface = %name, "Found interface in snapshot");

        let type_parameters = decl
            .type_parameters
            .as_ref()
            .map(|tp| self.convert_type_parameters(tp))
            .unwrap_or_default();

        let mut properties = Vec::new();
        let mut index_signature = None;
        let mut call_signatures = Vec::new();
        let mut construct_signatures = Vec::new();

        for sig in &decl.body.body {
            match sig {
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
                    // Convert method signature to property with function type
                    if let Some(obj_prop) = self.convert_method_to_property(method) {
                        properties.push(obj_prop);
                    }
                }
            }
        }

        let extends: Vec<ResolvedType> = decl
            .extends
            .iter()
            .map(|heritage| {
                // Convert the heritage expression (usually an identifier) to a type reference
                let name = self.get_expression_name(&heritage.expression);
                let type_arguments = heritage
                    .type_arguments
                    .as_ref()
                    .map(|params| params.params.iter().map(|t| self.convert_type(t)).collect())
                    .unwrap_or_default();
                ResolvedType::TypeReference {
                    name,
                    type_arguments,
                }
            })
            .collect();

        self.data.interfaces.push(InterfaceDefinition {
            name,
            type_parameters,
            properties,
            index_signature,
            call_signatures,
            construct_signatures,
            extends,
            span: self.source_span(decl.id.span),
        });
    }

    fn visit_ts_type_alias_declaration(&mut self, decl: &TSTypeAliasDeclaration<'a>) {
        let name = decl.id.name.to_string();
        trace!(type_alias = %name, "Found type alias in snapshot");

        let type_parameters = decl
            .type_parameters
            .as_ref()
            .map(|tp| self.convert_type_parameters(tp))
            .unwrap_or_default();

        let resolved_type = self.convert_type(&decl.type_annotation);

        self.data.type_aliases.push(TypeAliasDefinition {
            name,
            type_parameters,
            resolved_type,
            span: self.source_span(decl.id.span),
        });
    }

    fn visit_ts_enum_declaration(&mut self, decl: &TSEnumDeclaration<'a>) {
        let name = decl.id.name.to_string();
        trace!(enum_name = %name, "Found enum in snapshot");

        let members: Vec<EnumMember> = decl
            .body
            .members
            .iter()
            .map(|member| {
                let member_name = match &member.id {
                    TSEnumMemberName::Identifier(id) => id.name.to_string(),
                    TSEnumMemberName::String(s) => s.value.to_string(),
                    _ => {
                        return EnumMember {
                            name: String::new(),
                            value: None,
                            span: self.source_span(member.id.span()),
                        };
                    }
                };

                let value = member.initializer.as_ref().and_then(|init| match init {
                    Expression::StringLiteral(s) => {
                        Some(ResolvedType::StringLiteral(s.value.to_string()))
                    }
                    Expression::NumericLiteral(n) => {
                        Some(ResolvedType::NumberLiteral(n.value.to_string()))
                    }
                    _ => None,
                });

                EnumMember {
                    name: member_name,
                    value,
                    span: self.source_span(member.id.span()),
                }
            })
            .collect();

        self.data.enums.push(EnumDefinition {
            name,
            members,
            is_const: decl.r#const,
            span: self.source_span(decl.id.span),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_load_snapshot_simple() {
        let content = r#"/**
 * Tenet API Snapshot
 * @generated 2026-01-10T12:00:00Z
 */

export declare class TestDO extends DurableObject {
    getData(id: string): Promise<string>;
    updateData(id: string, data: string): Promise<void>;
}
"#;

        let classes = load_snapshot_from_source(content, Path::new("test.d.ts")).unwrap();

        assert_eq!(classes.len(), 1);
        assert_eq!(classes[0].name, "TestDO");
        assert_eq!(classes[0].extends, ClassKind::DurableObject);
        assert_eq!(classes[0].methods.len(), 2);

        let get_data = &classes[0].methods[0];
        assert_eq!(get_data.name, "getData");
        assert_eq!(classes[0].span, None);
        assert_eq!(get_data.span, None);
        assert!(get_data.implementation.is_some());

        let impl_sig = get_data.implementation.as_ref().unwrap();
        assert_eq!(impl_sig.parameters.len(), 1);
        assert_eq!(impl_sig.parameters[0].name, "id");
        assert_eq!(impl_sig.parameters[0].span, None);
    }

    #[test]
    fn test_load_snapshot_with_types() {
        let content = r#"/**
 * Tenet API Snapshot
 * @generated 2026-01-10T12:00:00Z
 */

export interface UserData {
    id: string;
    name: string;
}

export declare class UserDO extends DurableObject {
    getUser(id: string): Promise<UserData>;
}
"#;

        let classes = load_snapshot_from_source(content, Path::new("test.d.ts")).unwrap();

        assert_eq!(classes.len(), 1);
        assert_eq!(classes[0].name, "UserDO");

        let method = &classes[0].methods[0];
        let impl_sig = method.implementation.as_ref().unwrap();
        let ret_type = impl_sig.return_type.as_ref().unwrap();

        // Should be Promise<UserData>
        match ret_type.as_ref() {
            ResolvedType::Promise(inner) => match inner.as_ref() {
                ResolvedType::TypeReference { name, .. } => {
                    assert_eq!(name, "UserData");
                }
                _ => panic!("Expected TypeReference inside Promise"),
            },
            _ => panic!("Expected Promise type"),
        }
    }

    #[test]
    fn test_load_snapshot_worker_entrypoint() {
        let content = r#"/**
 * Tenet API Snapshot
 * @generated 2026-01-10T12:00:00Z
 */

export declare class MyWorker extends WorkerEntrypoint {
    fetch(request: Request): Promise<Response>;
}
"#;

        let classes = load_snapshot_from_source(content, Path::new("test.d.ts")).unwrap();

        assert_eq!(classes.len(), 1);
        assert_eq!(classes[0].name, "MyWorker");
        assert_eq!(classes[0].extends, ClassKind::WorkerEntrypoint);
    }
}
