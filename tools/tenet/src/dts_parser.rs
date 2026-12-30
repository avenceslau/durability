//! Parser for TypeScript declaration files (.d.ts).
//!
//! This module provides on-demand parsing of external type definitions
//! from node_modules. It extracts interfaces, type aliases, class declarations,
//! and exports from .d.ts files so they can be used in type resolution.

use crate::types::{
    ClassDeclaration, EnumDefinition, EnumMember, ExportInfo, ExportKind, FunctionType, ImportInfo,
    ImportKind, IndexSignature, InterfaceDefinition, ObjectProperty, ObjectType, Parameter,
    ResolvedType, TupleElement, TypeAliasDefinition, TypeParameter,
};
use oxc::allocator::Allocator;
use oxc::ast::ast::*;
use oxc::ast_visit::Visit;
use oxc::parser::Parser;
use oxc::span::SourceType;
use rustc_hash::FxHashMap;
use std::path::Path;

/// Result of parsing a .d.ts file.
#[derive(Debug, Default)]
pub struct DtsParseResult {
    /// Type aliases defined in the file.
    pub type_aliases: FxHashMap<String, TypeAliasDefinition>,
    /// Interfaces defined in the file.
    pub interfaces: FxHashMap<String, InterfaceDefinition>,
    /// Enum definitions in the file.
    pub enums: FxHashMap<String, EnumDefinition>,
    /// Class declarations (for tracking inheritance chains).
    pub classes: FxHashMap<String, ClassDeclaration>,
    /// Imports from the file (for tracking import sources).
    pub imports: Vec<ImportInfo>,
    /// Exports from the file.
    pub exports: Vec<ExportInfo>,
    /// Local names behind renamed exports, as in `export { Agent as t }`.
    pub renamed_exports: FxHashMap<String, String>,
}

/// Parse a .d.ts file and extract type definitions.
///
/// Returns `None` if the file cannot be read or parsed.
pub fn parse_dts_file(path: &Path) -> Option<DtsParseResult> {
    let source = std::fs::read_to_string(path).ok()?;
    parse_dts_source(&source, path)
}

/// Parse .d.ts source code and extract type definitions.
pub fn parse_dts_source(source: &str, path: &Path) -> Option<DtsParseResult> {
    let allocator = Allocator::default();
    let source_type = SourceType::d_ts();

    let parser = Parser::new(&allocator, source, source_type);
    let result = parser.parse();

    // If parsing completely failed, return None
    if !result.errors.is_empty() && result.program.body.is_empty() {
        return None;
    }

    let mut extractor = DtsExtractor::new(path.to_string_lossy().to_string());
    extractor.visit_program(&result.program);

    Some(DtsParseResult {
        type_aliases: extractor.type_aliases,
        interfaces: extractor.interfaces,
        enums: extractor.enums,
        classes: extractor.classes,
        imports: extractor.imports,
        exports: extractor.exports,
        renamed_exports: extractor.renamed_exports,
    })
}

pub(crate) fn negative_literal(unary: &UnaryExpression) -> ResolvedType {
    match &unary.argument {
        Expression::NumericLiteral(n) => ResolvedType::NumberLiteral(format!("-{}", n.value)),
        Expression::BigIntLiteral(n) => ResolvedType::NumberLiteral(format!("-{}", n.value)),
        _ => ResolvedType::Unknown,
    }
}

/// `import("module").Name`, written as `import(module).Name`.
pub(crate) fn import_type_name(import: &TSImportType) -> String {
    let mut name = format!("import({})", import.source.value);
    if let Some(qualifier) = &import.qualifier {
        name.push('.');
        name.push_str(&import_qualifier(qualifier));
    }
    name
}

fn import_qualifier(qualifier: &TSImportTypeQualifier) -> String {
    match qualifier {
        TSImportTypeQualifier::Identifier(id) => id.name.to_string(),
        TSImportTypeQualifier::QualifiedName(name) => {
            format!("{}.{}", import_qualifier(&name.left), name.right.name)
        }
    }
}

/// AST visitor for extracting type information from .d.ts files.
struct DtsExtractor {
    #[allow(dead_code)]
    file_path: String,
    type_aliases: FxHashMap<String, TypeAliasDefinition>,
    interfaces: FxHashMap<String, InterfaceDefinition>,
    enums: FxHashMap<String, EnumDefinition>,
    classes: FxHashMap<String, ClassDeclaration>,
    imports: Vec<ImportInfo>,
    exports: Vec<ExportInfo>,
    renamed_exports: FxHashMap<String, String>,
}

impl DtsExtractor {
    fn new(file_path: String) -> Self {
        Self {
            file_path,
            type_aliases: FxHashMap::default(),
            interfaces: FxHashMap::default(),
            enums: FxHashMap::default(),
            classes: FxHashMap::default(),
            imports: Vec::new(),
            exports: Vec::new(),
            renamed_exports: FxHashMap::default(),
        }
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

            TSType::TSTypePredicate(_) => ResolvedType::Boolean,
            TSType::TSIntrinsicKeyword(_) => ResolvedType::Unknown,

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
                let inner = self.convert_tuple_element(&named.element_type);
                TupleElement {
                    type_: inner.type_,
                    optional: named.optional,
                    rest: inner.rest,
                    label: Some(named.label.name.to_string()),
                }
            }
            _ => {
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

        Some(ObjectProperty {
            name,
            type_,
            optional: prop.optional,
            readonly: prop.readonly,
            span: None, // .d.ts files don't track source spans
        })
    }

    fn convert_method_to_property(&self, method: &TSMethodSignature) -> Option<ObjectProperty> {
        let name = match &method.key {
            PropertyKey::StaticIdentifier(id) => id.name.to_string(),
            PropertyKey::StringLiteral(s) => s.value.to_string(),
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
            span: None, // .d.ts files don't track source spans
        })
    }

    fn convert_index_signature(&self, idx: &TSIndexSignature) -> IndexSignature {
        let key_type = idx
            .parameters
            .first()
            .map(|p| self.convert_type(&p.type_annotation.type_annotation))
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
                    span: None, // .d.ts files don't track source spans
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
                    span: None, // .d.ts files don't track source spans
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
}

impl<'a> Visit<'a> for DtsExtractor {
    fn visit_import_declaration(&mut self, decl: &ImportDeclaration<'a>) {
        let source = decl.source.value.to_string();

        if let Some(specifiers) = &decl.specifiers {
            for specifier in specifiers {
                match specifier {
                    ImportDeclarationSpecifier::ImportSpecifier(spec) => {
                        let imported = spec.imported.name().to_string();
                        let local = spec.local.name.to_string();
                        self.imports.push(ImportInfo {
                            source: source.clone(),
                            kind: ImportKind::Named { imported, local },
                        });
                    }
                    ImportDeclarationSpecifier::ImportDefaultSpecifier(spec) => {
                        self.imports.push(ImportInfo {
                            source: source.clone(),
                            kind: ImportKind::Default {
                                local: spec.local.name.to_string(),
                            },
                        });
                    }
                    ImportDeclarationSpecifier::ImportNamespaceSpecifier(spec) => {
                        self.imports.push(ImportInfo {
                            source: source.clone(),
                            kind: ImportKind::Namespace {
                                local: spec.local.name.to_string(),
                            },
                        });
                    }
                }
            }
        }
    }

    fn visit_ts_type_alias_declaration(&mut self, decl: &TSTypeAliasDeclaration<'a>) {
        let name = decl.id.name.to_string();
        let type_parameters = decl
            .type_parameters
            .as_ref()
            .map(|params| self.convert_type_parameters(params))
            .unwrap_or_default();
        let resolved_type = self.convert_type(&decl.type_annotation);

        self.type_aliases.insert(
            name.clone(),
            TypeAliasDefinition {
                name,
                type_parameters,
                resolved_type,
                span: None, // .d.ts files don't track source spans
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

        self.interfaces.insert(
            name.clone(),
            InterfaceDefinition {
                name,
                type_parameters,
                properties,
                index_signature,
                call_signatures,
                construct_signatures,
                extends,
                span: None, // .d.ts files don't track source spans
            },
        );
    }

    fn visit_export_named_declaration(&mut self, decl: &ExportNamedDeclaration<'a>) {
        // Handle re-exports: export { Foo } from './bar'
        if let Some(source) = &decl.source {
            for specifier in &decl.specifiers {
                let exported = specifier.exported.name().to_string();
                let original_name = specifier.local.name().to_string();
                self.exports.push(ExportInfo {
                    name: exported,
                    kind: ExportKind::ReExport {
                        source: source.value.to_string(),
                        original_name,
                    },
                });
            }
        } else {
            // Regular named exports
            for specifier in &decl.specifiers {
                let name = specifier.exported.name().to_string();
                let local = specifier.local.name().to_string();
                if local != name {
                    self.renamed_exports.insert(name.clone(), local);
                }
                self.exports.push(ExportInfo {
                    name,
                    kind: ExportKind::Named,
                });
            }
        }

        // Process declarations if present
        if let Some(declaration) = &decl.declaration {
            self.visit_declaration(declaration);
        }
    }

    fn visit_export_default_declaration(&mut self, decl: &ExportDefaultDeclaration<'a>) {
        self.exports.push(ExportInfo {
            name: "default".to_string(),
            kind: ExportKind::Default,
        });

        // Continue visiting to process the declaration
        oxc::ast_visit::walk::walk_export_default_declaration(self, decl);
    }

    fn visit_export_all_declaration(&mut self, decl: &ExportAllDeclaration<'a>) {
        // export * from './module'
        // We track this as a special re-export
        self.exports.push(ExportInfo {
            name: "*".to_string(),
            kind: ExportKind::ReExport {
                source: decl.source.value.to_string(),
                original_name: "*".to_string(),
            },
        });
    }

    // Handle ambient module declarations: declare module "foo" { ... }
    fn visit_ts_module_declaration(&mut self, decl: &TSModuleDeclaration<'a>) {
        // Only process if it has a body (not just declare module "foo";)
        if let Some(body) = &decl.body {
            match body {
                TSModuleDeclarationBody::TSModuleBlock(block) => {
                    for stmt in &block.body {
                        self.visit_statement(stmt);
                    }
                }
                TSModuleDeclarationBody::TSModuleDeclaration(inner) => {
                    self.visit_ts_module_declaration(inner);
                }
            }
        }
    }

    // Handle class declarations for tracking inheritance chains
    fn visit_class(&mut self, class: &Class<'a>) {
        let class_name = match &class.id {
            Some(id) => id.name.to_string(),
            None => return, // Skip anonymous classes
        };

        // Extract superclass name if present
        let superclass = class.super_class.as_ref().and_then(|extends| {
            match extends {
                Expression::Identifier(id) => Some(id.name.to_string()),
                Expression::StaticMemberExpression(member) => {
                    // Handle cases like cloudflare.DurableObject
                    Some(member.property.name.to_string())
                }
                _ => None,
            }
        });

        self.classes.insert(
            class_name.clone(),
            ClassDeclaration {
                name: class_name,
                superclass,
            },
        );
    }

    // Handle enum declarations
    fn visit_ts_enum_declaration(&mut self, decl: &TSEnumDeclaration<'a>) {
        let name = decl.id.name.to_string();
        let is_const = decl.r#const;

        let members: Vec<EnumMember> = decl
            .body
            .members
            .iter()
            .filter_map(|member| {
                let member_name = match &member.id {
                    TSEnumMemberName::Identifier(id) => id.name.to_string(),
                    TSEnumMemberName::String(s) => s.value.to_string(),
                    TSEnumMemberName::ComputedString(s) => s.value.to_string(),
                    TSEnumMemberName::ComputedTemplateString(_) => return None, // Skip computed template strings
                };

                let value = member.initializer.as_ref().and_then(|init| {
                    match init {
                        Expression::StringLiteral(s) => {
                            Some(ResolvedType::StringLiteral(s.value.to_string()))
                        }
                        Expression::NumericLiteral(n) => {
                            // n.raw is Option<Atom>, use value instead
                            Some(ResolvedType::NumberLiteral(n.value.to_string()))
                        }
                        Expression::UnaryExpression(unary) => {
                            // Handle negative numbers like -1
                            if let Expression::NumericLiteral(n) = &unary.argument {
                                // Use the operator's as_str method and value for the number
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
                    }
                });

                Some(EnumMember {
                    name: member_name,
                    computed: value.is_none() && member.initializer.is_some(),
                    value,
                    span: None, // .d.ts files don't track source spans
                })
            })
            .collect();

        self.enums.insert(
            name.clone(),
            EnumDefinition {
                name,
                members,
                is_const,
                span: None, // .d.ts files don't track source spans
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_simple_interface() {
        let source = r#"
export interface Request {
    url: string;
    method: string;
    body?: unknown;
}
"#;

        let result = parse_dts_source(source, Path::new("test.d.ts")).unwrap();

        assert!(result.interfaces.contains_key("Request"));
        let request = &result.interfaces["Request"];
        assert_eq!(request.properties.len(), 3);

        let url_prop = request.properties.iter().find(|p| p.name == "url").unwrap();
        assert_eq!(url_prop.type_, ResolvedType::String);
        assert!(!url_prop.optional);

        let body_prop = request
            .properties
            .iter()
            .find(|p| p.name == "body")
            .unwrap();
        assert!(body_prop.optional);
    }

    #[test]
    fn test_parse_type_alias() {
        let source = r#"
export type RequestInfo = {
    id: string;
    timestamp: number;
};
"#;

        let result = parse_dts_source(source, Path::new("test.d.ts")).unwrap();

        assert!(result.type_aliases.contains_key("RequestInfo"));
        let alias = &result.type_aliases["RequestInfo"];

        if let ResolvedType::Object(obj) = &alias.resolved_type {
            assert_eq!(obj.properties.len(), 2);
        } else {
            panic!("Expected object type");
        }
    }

    #[test]
    fn test_parse_generic_interface() {
        let source = r#"
export interface Response<T> {
    data: T;
    status: number;
}
"#;

        let result = parse_dts_source(source, Path::new("test.d.ts")).unwrap();

        assert!(result.interfaces.contains_key("Response"));
        let response = &result.interfaces["Response"];
        assert_eq!(response.type_parameters.len(), 1);
        assert_eq!(response.type_parameters[0].name, "T");
    }

    #[test]
    fn test_parse_exports() {
        let source = r#"
export interface Foo {}
export type Bar = string;
export { Baz } from './baz';
"#;

        let result = parse_dts_source(source, Path::new("test.d.ts")).unwrap();

        // Check that re-export is captured
        let reexport = result
            .exports
            .iter()
            .find(|e| e.name == "Baz")
            .expect("Should have Baz export");
        assert!(matches!(reexport.kind, ExportKind::ReExport { .. }));
    }
}
