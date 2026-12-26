use serde::{Deserialize, Serialize};
use std::fmt;

/// Source location (1-based line and column).
///
/// Used to track where definitions appear in source code for accurate
/// error reporting in the LSP and CLI output.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct SourceSpan {
    pub line: u32,
    pub column: u32,
}

impl SourceSpan {
    pub fn new(line: u32, column: u32) -> Self {
        Self { line, column }
    }
}

impl fmt::Display for SourceSpan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}", self.line, self.column)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value")]
pub enum ResolvedType {
    String,
    Number,
    Boolean,
    Null,
    Undefined,
    Void,
    Never,
    Any,
    Unknown,
    BigInt,
    Symbol,

    Array(Box<ResolvedType>),
    Tuple(Vec<TupleElement>),
    Union(Vec<ResolvedType>),
    Intersection(Vec<ResolvedType>),
    Object(Box<ObjectType>),
    Function(Box<FunctionType>),

    TypeReference {
        name: String,
        type_arguments: Vec<ResolvedType>,
    },

    StringLiteral(String),
    NumberLiteral(String),
    BooleanLiteral(bool),

    Promise(Box<ResolvedType>),

    Conditional {
        check_type: Box<ResolvedType>,
        extends_type: Box<ResolvedType>,
        true_type: Box<ResolvedType>,
        false_type: Box<ResolvedType>,
    },

    Mapped {
        type_parameter: String,
        constraint: Box<ResolvedType>,
        template_type: Box<ResolvedType>,
        readonly: Option<bool>,
        optional: Option<bool>,
    },

    IndexAccess {
        object_type: Box<ResolvedType>,
        index_type: Box<ResolvedType>,
    },
    KeyOf(Box<ResolvedType>),
    TypeOf(String),
    Infer(String),

    TemplateLiteral {
        quasis: Vec<String>,
        types: Vec<ResolvedType>,
    },
    This,
    Readonly(Box<ResolvedType>),

    /// A named type that has been resolved to its underlying structure.
    /// Preserves the original name for error messages while allowing
    /// structural comparison of the resolved type.
    Named {
        name: String,
        type_arguments: Vec<ResolvedType>,
        resolved: Box<ResolvedType>,
    },
}

impl fmt::Display for ResolvedType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ResolvedType::String => write!(f, "string"),
            ResolvedType::Number => write!(f, "number"),
            ResolvedType::Boolean => write!(f, "boolean"),
            ResolvedType::Null => write!(f, "null"),
            ResolvedType::Undefined => write!(f, "undefined"),
            ResolvedType::Void => write!(f, "void"),
            ResolvedType::Never => write!(f, "never"),
            ResolvedType::Any => write!(f, "any"),
            ResolvedType::Unknown => write!(f, "unknown"),
            ResolvedType::BigInt => write!(f, "bigint"),
            ResolvedType::Symbol => write!(f, "symbol"),
            ResolvedType::Array(inner) => write!(f, "{}[]", inner),
            ResolvedType::Tuple(elements) => {
                write!(f, "[")?;
                for (i, elem) in elements.iter().enumerate() {
                    if i > 0 {
                        write!(f, ", ")?;
                    }
                    if elem.optional {
                        write!(f, "{}?", elem.type_)?;
                    } else if elem.rest {
                        write!(f, "...{}", elem.type_)?;
                    } else {
                        write!(f, "{}", elem.type_)?;
                    }
                }
                write!(f, "]")
            }
            ResolvedType::Union(types) => write_types(f, types, " | "),
            ResolvedType::Intersection(types) => write_types(f, types, " & "),
            ResolvedType::Object(obj) => {
                write!(f, "{{ ")?;
                for (i, prop) in obj.properties.iter().enumerate() {
                    if i > 0 {
                        write!(f, "; ")?;
                    }
                    if prop.readonly {
                        write!(f, "readonly ")?;
                    }
                    write!(f, "{}", prop.name)?;
                    if prop.optional {
                        write!(f, "?")?;
                    }
                    write!(f, ": {}", prop.type_)?;
                }
                if let Some(idx) = &obj.index_signature {
                    if !obj.properties.is_empty() {
                        write!(f, "; ")?;
                    }
                    write!(f, "[{}]: {}", idx.key_type, idx.value_type)?;
                }
                write!(f, " }}")
            }
            ResolvedType::Function(func) => {
                write_parameters(f, &func.parameters)?;
                write!(f, " => ")?;
                match &func.return_type {
                    Some(rt) => write!(f, "{}", rt),
                    None => write!(f, "void"),
                }
            }
            ResolvedType::StringLiteral(s) => write!(f, "\"{}\"", s),
            ResolvedType::NumberLiteral(n) => write!(f, "{}", n),
            ResolvedType::BooleanLiteral(b) => write!(f, "{}", b),
            ResolvedType::Promise(inner) => write!(f, "Promise<{}>", inner),
            ResolvedType::Conditional {
                check_type,
                extends_type,
                true_type,
                false_type,
            } => {
                write!(
                    f,
                    "{} extends {} ? {} : {}",
                    check_type, extends_type, true_type, false_type
                )
            }
            ResolvedType::Mapped {
                type_parameter,
                constraint,
                template_type,
                ..
            } => {
                write!(
                    f,
                    "{{ [{}  in {}]: {} }}",
                    type_parameter, constraint, template_type
                )
            }
            ResolvedType::IndexAccess {
                object_type,
                index_type,
            } => {
                write!(f, "{}[{}]", object_type, index_type)
            }
            ResolvedType::KeyOf(inner) => write!(f, "keyof {}", inner),
            ResolvedType::TypeOf(name) => write!(f, "typeof {}", name),
            ResolvedType::Infer(name) => write!(f, "infer {}", name),
            ResolvedType::TemplateLiteral { quasis, types } => {
                write!(f, "`")?;
                for (i, quasi) in quasis.iter().enumerate() {
                    write!(f, "{}", quasi)?;
                    if i < types.len() {
                        write!(f, "${{{}}}", types[i])?;
                    }
                }
                write!(f, "`")
            }
            ResolvedType::This => write!(f, "this"),
            ResolvedType::Readonly(inner) => write!(f, "Readonly<{}>", inner),
            ResolvedType::TypeReference {
                name,
                type_arguments,
            }
            | ResolvedType::Named {
                name,
                type_arguments,
                ..
            } => {
                write!(f, "{}", name)?;
                if !type_arguments.is_empty() {
                    write!(f, "<")?;
                    write_types(f, type_arguments, ", ")?;
                    write!(f, ">")?;
                }
                Ok(())
            }
        }
    }
}

fn write_types(f: &mut fmt::Formatter<'_>, types: &[ResolvedType], separator: &str) -> fmt::Result {
    for (index, ty) in types.iter().enumerate() {
        if index > 0 {
            f.write_str(separator)?;
        }
        write!(f, "{ty}")?;
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct TupleElement {
    pub type_: ResolvedType,
    pub optional: bool,
    pub rest: bool,
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ObjectType {
    pub properties: Vec<ObjectProperty>,
    pub index_signature: Option<Box<IndexSignature>>,
    pub call_signatures: Vec<FunctionType>,
    pub construct_signatures: Vec<FunctionType>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ObjectProperty {
    pub name: String,
    pub type_: ResolvedType,
    pub optional: bool,
    pub readonly: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span: Option<SourceSpan>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct IndexSignature {
    pub key_type: Box<ResolvedType>,
    pub value_type: Box<ResolvedType>,
    pub readonly: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct FunctionType {
    pub type_parameters: Vec<TypeParameter>,
    pub parameters: Vec<Parameter>,
    pub return_type: Option<Box<ResolvedType>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MethodSignature {
    pub name: String,
    pub is_static: bool,
    pub is_async: bool,
    pub type_parameters: Vec<TypeParameter>,
    pub overloads: Vec<OverloadSignature>,
    pub implementation: Option<FunctionSignature>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span: Option<SourceSpan>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OverloadSignature {
    pub type_parameters: Vec<TypeParameter>,
    pub parameters: Vec<Parameter>,
    pub return_type: Option<Box<ResolvedType>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span: Option<SourceSpan>,
}

fn write_parameters(f: &mut fmt::Formatter<'_>, parameters: &[Parameter]) -> fmt::Result {
    write!(f, "(")?;
    for (i, param) in parameters.iter().enumerate() {
        if i > 0 {
            write!(f, ", ")?;
        }
        if param.rest {
            write!(f, "...")?;
        }
        write!(f, "{}", param.name)?;
        if param.optional {
            write!(f, "?")?;
        }
        if let Some(t) = &param.type_ {
            write!(f, ": {}", t)?;
        }
    }
    write!(f, ")")
}

impl fmt::Display for OverloadSignature {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write_parameters(f, &self.parameters)?;
        if let Some(rt) = &self.return_type {
            write!(f, ": {}", rt)?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FunctionSignature {
    pub type_parameters: Vec<TypeParameter>,
    pub parameters: Vec<Parameter>,
    pub return_type: Option<Box<ResolvedType>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span: Option<SourceSpan>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Parameter {
    pub name: String,
    pub type_: Option<ResolvedType>,
    pub optional: bool,
    pub rest: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span: Option<SourceSpan>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct TypeParameter {
    pub name: String,
    pub constraint: Option<ResolvedType>,
    pub default: Option<ResolvedType>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClassDefinition {
    pub name: String,
    pub file_path: String,
    pub extends: ClassKind,
    /// The framework class kind alone cannot identify inherited methods.
    /// Keep the immediate superclass name to follow user-defined parents.
    pub extends_name: String,
    pub methods: Vec<MethodSignature>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span: Option<SourceSpan>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ClassKind {
    DurableObject,
    WorkerEntrypoint,
}

impl ClassKind {
    pub fn from_base_class(name: &str) -> Option<Self> {
        match name {
            "DurableObject" => Some(Self::DurableObject),
            "WorkerEntrypoint" => Some(Self::WorkerEntrypoint),
            _ => None,
        }
    }
}

impl fmt::Display for ClassKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ClassKind::DurableObject => write!(f, "DurableObject"),
            ClassKind::WorkerEntrypoint => write!(f, "WorkerEntrypoint"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum BreakingChange {
    ClassRemoved {
        class_name: String,
        file_path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
    },
    MethodRemoved {
        class_name: String,
        method_name: String,
        file_path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
        /// Source location in head (points to class since method is gone).
        #[serde(skip_serializing_if = "Option::is_none")]
        location: Option<SourceSpan>,
    },
    OverloadRemoved {
        class_name: String,
        method_name: String,
        file_path: String,
        signature: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        location: Option<SourceSpan>,
    },
    ParameterAdded {
        class_name: String,
        method_name: String,
        file_path: String,
        param_name: String,
        param_index: usize,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        location: Option<SourceSpan>,
    },
    ParameterRemoved {
        class_name: String,
        method_name: String,
        file_path: String,
        param_name: String,
        param_index: usize,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        location: Option<SourceSpan>,
    },
    ParameterTypeChanged {
        class_name: String,
        method_name: String,
        file_path: String,
        param_name: String,
        old_type: String,
        new_type: String,
        reason: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        location: Option<SourceSpan>,
    },
    ReturnTypeChanged {
        class_name: String,
        method_name: String,
        file_path: String,
        old_type: String,
        new_type: String,
        reason: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        location: Option<SourceSpan>,
    },
    TypeParameterConstraintChanged {
        class_name: String,
        method_name: String,
        file_path: String,
        type_param_name: String,
        old_constraint: Option<String>,
        new_constraint: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        location: Option<SourceSpan>,
    },
    MethodBecamePrivate {
        class_name: String,
        method_name: String,
        file_path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        location: Option<SourceSpan>,
    },
    ParameterBecameRequired {
        class_name: String,
        method_name: String,
        file_path: String,
        param_name: String,
        param_index: usize,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        location: Option<SourceSpan>,
    },
    TypeDefinitionPropertyAdded {
        type_name: String,
        property_name: String,
        file_path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        location: Option<SourceSpan>,
    },
    TypeDefinitionPropertyRemoved {
        type_name: String,
        property_name: String,
        file_path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        location: Option<SourceSpan>,
    },
    TypeDefinitionPropertyTypeChanged {
        type_name: String,
        property_name: String,
        file_path: String,
        old_type: String,
        new_type: String,
        reason: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        location: Option<SourceSpan>,
    },
    EnumMemberRemoved {
        enum_name: String,
        member_name: String,
        file_path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        location: Option<SourceSpan>,
    },
    EnumMemberValueChanged {
        enum_name: String,
        member_name: String,
        file_path: String,
        old_value: String,
        new_value: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        location: Option<SourceSpan>,
    },
}

impl BreakingChange {
    pub fn class_name(&self) -> &str {
        match self {
            BreakingChange::ClassRemoved { class_name, .. }
            | BreakingChange::MethodRemoved { class_name, .. }
            | BreakingChange::OverloadRemoved { class_name, .. }
            | BreakingChange::ParameterAdded { class_name, .. }
            | BreakingChange::ParameterRemoved { class_name, .. }
            | BreakingChange::ParameterTypeChanged { class_name, .. }
            | BreakingChange::ReturnTypeChanged { class_name, .. }
            | BreakingChange::TypeParameterConstraintChanged { class_name, .. }
            | BreakingChange::MethodBecamePrivate { class_name, .. }
            | BreakingChange::ParameterBecameRequired { class_name, .. } => class_name,
            BreakingChange::TypeDefinitionPropertyAdded { type_name, .. }
            | BreakingChange::TypeDefinitionPropertyRemoved { type_name, .. }
            | BreakingChange::TypeDefinitionPropertyTypeChanged { type_name, .. } => type_name,
            BreakingChange::EnumMemberRemoved { enum_name, .. }
            | BreakingChange::EnumMemberValueChanged { enum_name, .. } => enum_name,
        }
    }

    pub fn file_path(&self) -> &str {
        match self {
            BreakingChange::ClassRemoved { file_path, .. }
            | BreakingChange::MethodRemoved { file_path, .. }
            | BreakingChange::OverloadRemoved { file_path, .. }
            | BreakingChange::ParameterAdded { file_path, .. }
            | BreakingChange::ParameterRemoved { file_path, .. }
            | BreakingChange::ParameterTypeChanged { file_path, .. }
            | BreakingChange::ReturnTypeChanged { file_path, .. }
            | BreakingChange::TypeParameterConstraintChanged { file_path, .. }
            | BreakingChange::MethodBecamePrivate { file_path, .. }
            | BreakingChange::ParameterBecameRequired { file_path, .. }
            | BreakingChange::TypeDefinitionPropertyAdded { file_path, .. }
            | BreakingChange::TypeDefinitionPropertyRemoved { file_path, .. }
            | BreakingChange::TypeDefinitionPropertyTypeChanged { file_path, .. }
            | BreakingChange::EnumMemberRemoved { file_path, .. }
            | BreakingChange::EnumMemberValueChanged { file_path, .. } => file_path,
        }
    }

    pub fn package_name(&self) -> Option<&str> {
        match self {
            BreakingChange::ClassRemoved { package_name, .. }
            | BreakingChange::MethodRemoved { package_name, .. }
            | BreakingChange::OverloadRemoved { package_name, .. }
            | BreakingChange::ParameterAdded { package_name, .. }
            | BreakingChange::ParameterRemoved { package_name, .. }
            | BreakingChange::ParameterTypeChanged { package_name, .. }
            | BreakingChange::ReturnTypeChanged { package_name, .. }
            | BreakingChange::TypeParameterConstraintChanged { package_name, .. }
            | BreakingChange::MethodBecamePrivate { package_name, .. }
            | BreakingChange::ParameterBecameRequired { package_name, .. }
            | BreakingChange::TypeDefinitionPropertyAdded { package_name, .. }
            | BreakingChange::TypeDefinitionPropertyRemoved { package_name, .. }
            | BreakingChange::TypeDefinitionPropertyTypeChanged { package_name, .. }
            | BreakingChange::EnumMemberRemoved { package_name, .. }
            | BreakingChange::EnumMemberValueChanged { package_name, .. } => {
                package_name.as_deref()
            }
        }
    }

    pub fn with_package_name(mut self, pkg_name: Option<String>) -> Self {
        match &mut self {
            BreakingChange::ClassRemoved { package_name, .. }
            | BreakingChange::MethodRemoved { package_name, .. }
            | BreakingChange::OverloadRemoved { package_name, .. }
            | BreakingChange::ParameterAdded { package_name, .. }
            | BreakingChange::ParameterRemoved { package_name, .. }
            | BreakingChange::ParameterTypeChanged { package_name, .. }
            | BreakingChange::ReturnTypeChanged { package_name, .. }
            | BreakingChange::TypeParameterConstraintChanged { package_name, .. }
            | BreakingChange::MethodBecamePrivate { package_name, .. }
            | BreakingChange::ParameterBecameRequired { package_name, .. }
            | BreakingChange::TypeDefinitionPropertyAdded { package_name, .. }
            | BreakingChange::TypeDefinitionPropertyRemoved { package_name, .. }
            | BreakingChange::TypeDefinitionPropertyTypeChanged { package_name, .. }
            | BreakingChange::EnumMemberRemoved { package_name, .. }
            | BreakingChange::EnumMemberValueChanged { package_name, .. } => {
                *package_name = pkg_name;
            }
        }
        self
    }

    pub fn method_name(&self) -> Option<&str> {
        match self {
            BreakingChange::MethodRemoved { method_name, .. }
            | BreakingChange::OverloadRemoved { method_name, .. }
            | BreakingChange::ParameterAdded { method_name, .. }
            | BreakingChange::ParameterRemoved { method_name, .. }
            | BreakingChange::ParameterTypeChanged { method_name, .. }
            | BreakingChange::ReturnTypeChanged { method_name, .. }
            | BreakingChange::TypeParameterConstraintChanged { method_name, .. }
            | BreakingChange::MethodBecamePrivate { method_name, .. }
            | BreakingChange::ParameterBecameRequired { method_name, .. } => Some(method_name),
            BreakingChange::ClassRemoved { .. }
            | BreakingChange::TypeDefinitionPropertyAdded { .. }
            | BreakingChange::TypeDefinitionPropertyRemoved { .. }
            | BreakingChange::TypeDefinitionPropertyTypeChanged { .. }
            | BreakingChange::EnumMemberRemoved { .. }
            | BreakingChange::EnumMemberValueChanged { .. } => None,
        }
    }

    pub fn location(&self) -> Option<SourceSpan> {
        match self {
            BreakingChange::ClassRemoved { .. } => None,
            BreakingChange::MethodRemoved { location, .. }
            | BreakingChange::OverloadRemoved { location, .. }
            | BreakingChange::ParameterAdded { location, .. }
            | BreakingChange::ParameterRemoved { location, .. }
            | BreakingChange::ParameterTypeChanged { location, .. }
            | BreakingChange::ReturnTypeChanged { location, .. }
            | BreakingChange::TypeParameterConstraintChanged { location, .. }
            | BreakingChange::MethodBecamePrivate { location, .. }
            | BreakingChange::ParameterBecameRequired { location, .. }
            | BreakingChange::TypeDefinitionPropertyAdded { location, .. }
            | BreakingChange::TypeDefinitionPropertyRemoved { location, .. }
            | BreakingChange::TypeDefinitionPropertyTypeChanged { location, .. }
            | BreakingChange::EnumMemberRemoved { location, .. }
            | BreakingChange::EnumMemberValueChanged { location, .. } => *location,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TypeAliasDefinition {
    pub name: String,
    pub type_parameters: Vec<TypeParameter>,
    pub resolved_type: ResolvedType,
    pub span: Option<SourceSpan>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InterfaceDefinition {
    pub name: String,
    pub type_parameters: Vec<TypeParameter>,
    pub properties: Vec<ObjectProperty>,
    pub index_signature: Option<Box<IndexSignature>>,
    pub call_signatures: Vec<FunctionType>,
    pub construct_signatures: Vec<FunctionType>,
    pub extends: Vec<ResolvedType>,
    pub span: Option<SourceSpan>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnumDefinition {
    pub name: String,
    pub members: Vec<EnumMember>,
    pub is_const: bool,
    pub span: Option<SourceSpan>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnumMember {
    pub name: String,
    pub value: Option<ResolvedType>,
    pub span: Option<SourceSpan>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClassDeclaration {
    pub name: String,
    pub superclass: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportInfo {
    pub source: String,
    pub kind: ImportKind,
}

impl ImportInfo {
    pub fn imports_name(&self, name: &str) -> bool {
        match &self.kind {
            ImportKind::Named { local, .. } => local == name,
            ImportKind::Default { local } => local == name,
            ImportKind::Namespace { .. } => false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ImportKind {
    Named { imported: String, local: String },
    Default { local: String },
    Namespace { local: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportInfo {
    pub name: String,
    pub kind: ExportKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ExportKind {
    Named,
    Default,
    ReExport {
        source: String,
        original_name: String,
    },
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ComparisonResult {
    pub breaking_changes: Vec<BreakingChange>,
    pub summary: ComparisonSummary,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ComparisonSummary {
    pub classes_checked: usize,
    pub breaking_changes_count: usize,
}
