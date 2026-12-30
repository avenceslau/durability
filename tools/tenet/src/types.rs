//! Core data structures for TypeScript API compatibility checking.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

/// Source location (1-based line and column).
///
/// Used to track where definitions appear in source code for accurate
/// error reporting in the LSP and CLI output.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct SourceSpan {
    /// Line number (1-based)
    pub line: u32,
    /// Column number (1-based)
    pub column: u32,
}

impl SourceSpan {
    /// Create a new source span.
    pub fn new(line: u32, column: u32) -> Self {
        Self { line, column }
    }
}

impl fmt::Display for SourceSpan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}", self.line, self.column)
    }
}

/// Represents a resolved TypeScript type for comparison.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value")]
pub enum ResolvedType {
    // Primitives
    String,
    Number,
    Boolean,
    Null,
    Undefined,
    Void,
    Never,
    Any,
    /// `any` in a type the checker inferred, which it also prints for what it can't find, such as
    /// generated declarations missing from one checkout.
    InferredAny,
    Unknown,
    BigInt,
    Symbol,

    // Compound types
    Array(Box<ResolvedType>),
    Tuple(Vec<TupleElement>),
    Union(Vec<ResolvedType>),
    Intersection(Vec<ResolvedType>),

    // Object types
    Object(Box<ObjectType>),

    // Function types
    Function(Box<FunctionType>),

    // References (for named types we couldn't resolve)
    TypeReference {
        name: String,
        type_arguments: Vec<ResolvedType>,
    },

    // Literal types
    StringLiteral(String),
    NumberLiteral(String),
    BooleanLiteral(bool),

    // Promise wrapper
    Promise(Box<ResolvedType>),

    // Conditional types
    Conditional {
        check_type: Box<ResolvedType>,
        extends_type: Box<ResolvedType>,
        true_type: Box<ResolvedType>,
        false_type: Box<ResolvedType>,
    },

    // Mapped types (simplified representation)
    Mapped {
        type_parameter: String,
        constraint: Box<ResolvedType>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name_type: Option<Box<ResolvedType>>,
        template_type: Box<ResolvedType>,
        readonly: Option<bool>,
        optional: Option<bool>,
    },

    // Index access type: T[K]
    IndexAccess {
        object_type: Box<ResolvedType>,
        index_type: Box<ResolvedType>,
    },

    // Keyof type: keyof T
    KeyOf(Box<ResolvedType>),

    // Typeof type: typeof x
    TypeOf(String),

    // Infer type (used in conditional types)
    Infer(String),

    // Template literal type
    TemplateLiteral {
        quasis: Vec<String>,
        types: Vec<ResolvedType>,
    },

    // This type
    This,

    // Readonly wrapper (for readonly arrays, etc.)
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

impl ResolvedType {
    /// Rebuild this type with `map` applied to each type directly inside it.
    pub(crate) fn map_children(&self, map: &mut dyn FnMut(&Self) -> Self) -> Self {
        match self {
            Self::Array(inner) => Self::Array(Box::new(map(inner))),
            Self::Promise(inner) => Self::Promise(Box::new(map(inner))),
            Self::Readonly(inner) => Self::Readonly(Box::new(map(inner))),
            Self::KeyOf(inner) => Self::KeyOf(Box::new(map(inner))),
            Self::Union(members) => Self::Union(members.iter().map(map).collect()),
            Self::Intersection(members) => Self::Intersection(members.iter().map(map).collect()),
            Self::Tuple(elements) => Self::Tuple(
                elements
                    .iter()
                    .map(|element| TupleElement {
                        type_: map(&element.type_),
                        ..element.clone()
                    })
                    .collect(),
            ),
            Self::Object(object) => Self::Object(Box::new(ObjectType {
                properties: object
                    .properties
                    .iter()
                    .map(|property| ObjectProperty {
                        name: property.name.clone(),
                        type_: map(&property.type_),
                        optional: property.optional,
                        readonly: property.readonly,
                        span: property.span,
                    })
                    .collect(),
                index_signature: object.index_signature.as_ref().map(|index| {
                    Box::new(IndexSignature {
                        key_type: Box::new(map(&index.key_type)),
                        value_type: Box::new(map(&index.value_type)),
                        readonly: index.readonly,
                    })
                }),
                call_signatures: object
                    .call_signatures
                    .iter()
                    .map(|signature| signature.map_children(map))
                    .collect(),
                construct_signatures: object
                    .construct_signatures
                    .iter()
                    .map(|signature| signature.map_children(map))
                    .collect(),
            })),
            Self::Function(function) => Self::Function(Box::new(function.map_children(map))),
            Self::TypeReference {
                name,
                type_arguments,
            } => Self::TypeReference {
                name: name.clone(),
                type_arguments: type_arguments.iter().map(map).collect(),
            },
            Self::Named {
                name,
                type_arguments,
                resolved,
            } => Self::Named {
                name: name.clone(),
                type_arguments: type_arguments.iter().map(&mut *map).collect(),
                resolved: Box::new(map(resolved)),
            },
            Self::Conditional {
                check_type,
                extends_type,
                true_type,
                false_type,
            } => Self::Conditional {
                check_type: Box::new(map(check_type)),
                extends_type: Box::new(map(extends_type)),
                true_type: Box::new(map(true_type)),
                false_type: Box::new(map(false_type)),
            },
            Self::Mapped {
                type_parameter,
                constraint,
                name_type,
                template_type,
                readonly,
                optional,
            } => Self::Mapped {
                type_parameter: type_parameter.clone(),
                constraint: Box::new(map(constraint)),
                name_type: name_type.as_ref().map(|ty| Box::new(map(ty))),
                template_type: Box::new(map(template_type)),
                readonly: *readonly,
                optional: *optional,
            },
            Self::IndexAccess {
                object_type,
                index_type,
            } => Self::IndexAccess {
                object_type: Box::new(map(object_type)),
                index_type: Box::new(map(index_type)),
            },
            Self::TemplateLiteral { quasis, types } => Self::TemplateLiteral {
                quasis: quasis.clone(),
                types: types.iter().map(map).collect(),
            },
            Self::String
            | Self::Number
            | Self::Boolean
            | Self::Null
            | Self::Undefined
            | Self::Void
            | Self::Never
            | Self::Any
            | Self::InferredAny
            | Self::Unknown
            | Self::BigInt
            | Self::Symbol
            | Self::StringLiteral(_)
            | Self::NumberLiteral(_)
            | Self::BooleanLiteral(_)
            | Self::TypeOf(_)
            | Self::Infer(_)
            | Self::This => self.clone(),
        }
    }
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
            ResolvedType::Any | ResolvedType::InferredAny => write!(f, "any"),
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
            ResolvedType::Union(types) => {
                for (i, t) in types.iter().enumerate() {
                    if i > 0 {
                        write!(f, " | ")?;
                    }
                    write!(f, "{}", t)?;
                }
                Ok(())
            }
            ResolvedType::Intersection(types) => {
                for (i, t) in types.iter().enumerate() {
                    if i > 0 {
                        write!(f, " & ")?;
                    }
                    write!(f, "{}", t)?;
                }
                Ok(())
            }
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
                write!(f, "(")?;
                for (i, param) in func.parameters.iter().enumerate() {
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
                write!(f, ") => ")?;
                match &func.return_type {
                    Some(rt) => write!(f, "{}", rt),
                    None => write!(f, "void"),
                }
            }
            ResolvedType::TypeReference {
                name,
                type_arguments,
            } => {
                write!(f, "{}", name)?;
                if !type_arguments.is_empty() {
                    write!(f, "<")?;
                    for (i, arg) in type_arguments.iter().enumerate() {
                        if i > 0 {
                            write!(f, ", ")?;
                        }
                        write!(f, "{}", arg)?;
                    }
                    write!(f, ">")?;
                }
                Ok(())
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
            ResolvedType::Named {
                name,
                type_arguments,
                ..
            } => {
                write!(f, "{}", name)?;
                if !type_arguments.is_empty() {
                    write!(f, "<")?;
                    for (i, arg) in type_arguments.iter().enumerate() {
                        if i > 0 {
                            write!(f, ", ")?;
                        }
                        write!(f, "{}", arg)?;
                    }
                    write!(f, ">")?;
                }
                Ok(())
            }
        }
    }
}

/// Tuple element with optional/rest modifiers.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct TupleElement {
    pub type_: ResolvedType,
    pub optional: bool,
    pub rest: bool,
    pub label: Option<String>,
}

/// Object type with properties and optional index signature.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ObjectType {
    pub properties: Vec<ObjectProperty>,
    pub index_signature: Option<Box<IndexSignature>>,
    pub call_signatures: Vec<FunctionType>,
    pub construct_signatures: Vec<FunctionType>,
}

/// A property in an object type.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ObjectProperty {
    pub name: String,
    pub type_: ResolvedType,
    pub optional: bool,
    pub readonly: bool,
    /// Source location of the property definition.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span: Option<SourceSpan>,
}

/// Index signature: [key: string]: ValueType
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct IndexSignature {
    pub key_type: Box<ResolvedType>,
    pub value_type: Box<ResolvedType>,
    pub readonly: bool,
}

/// Function type representation.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct FunctionType {
    pub type_parameters: Vec<TypeParameter>,
    pub parameters: Vec<Parameter>,
    pub return_type: Option<Box<ResolvedType>>,
}

impl ResolvedType {
    /// Whether this type or any type inside it satisfies `matches`.
    pub(crate) fn any(&self, matches: &dyn Fn(&Self) -> bool) -> bool {
        let mut found = matches(self);
        if !found {
            self.map_children(&mut |child| {
                found = found || child.any(matches);
                Self::Unknown
            });
        }
        found
    }
}

impl FunctionType {
    fn map_children(&self, map: &mut dyn FnMut(&ResolvedType) -> ResolvedType) -> Self {
        Self {
            type_parameters: self.type_parameters.clone(),
            parameters: self
                .parameters
                .iter()
                .map(|parameter| Parameter {
                    name: parameter.name.clone(),
                    type_: parameter.type_.as_ref().map(&mut *map),
                    optional: parameter.optional,
                    rest: parameter.rest,
                    span: parameter.span,
                })
                .collect(),
            return_type: self.return_type.as_ref().map(|ty| Box::new(map(ty))),
        }
    }
}

/// Method signature for class methods.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MethodSignature {
    pub name: String,
    pub is_static: bool,
    pub is_async: bool,
    pub type_parameters: Vec<TypeParameter>,
    pub overloads: Vec<OverloadSignature>,
    pub implementation: Option<FunctionSignature>,
    /// Source location of the method definition.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span: Option<SourceSpan>,
}

/// Overload signature for method overloads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OverloadSignature {
    pub type_parameters: Vec<TypeParameter>,
    pub parameters: Vec<Parameter>,
    pub return_type: Option<Box<ResolvedType>>,
    /// Source location of the overload declaration.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span: Option<SourceSpan>,
}

impl fmt::Display for OverloadSignature {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "(")?;
        for (i, param) in self.parameters.iter().enumerate() {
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
        write!(f, ")")?;
        if let Some(rt) = &self.return_type {
            write!(f, ": {}", rt)?;
        }
        Ok(())
    }
}

/// Function signature (for implementation).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FunctionSignature {
    pub type_parameters: Vec<TypeParameter>,
    pub parameters: Vec<Parameter>,
    pub return_type: Option<Box<ResolvedType>>,
    /// Source location of the function signature.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span: Option<SourceSpan>,
}

/// Parameter in a function/method.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Parameter {
    pub name: String,
    pub type_: Option<ResolvedType>,
    pub optional: bool,
    pub rest: bool,
    /// Source location of the parameter.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span: Option<SourceSpan>,
}

/// Type parameter (generic).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct TypeParameter {
    pub name: String,
    pub constraint: Option<ResolvedType>,
    pub default: Option<ResolvedType>,
}

/// Class definition extracted from TypeScript source.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClassDefinition {
    pub name: String,
    pub file_path: String,
    pub extends: ClassKind,
    /// The framework class kind alone cannot identify inherited methods.
    /// Keep the immediate superclass name to follow user-defined parents.
    pub extends_name: String,
    pub methods: Vec<MethodSignature>,
    /// Source location of the class definition.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span: Option<SourceSpan>,
}

/// What kind of class this is (DurableObject or WorkerEntrypoint).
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
        /// Source location in head (points to method since overload is gone).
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
        /// Source location of the added parameter in head.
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
        /// Source location in head (points to method since parameter is gone).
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
        /// Source location of the parameter in head.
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
        /// Source location of the method in head.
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
        /// Source location of the method in head.
        #[serde(skip_serializing_if = "Option::is_none")]
        location: Option<SourceSpan>,
    },
    MethodBecamePrivate {
        class_name: String,
        method_name: String,
        file_path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
        /// Source location of the method in head.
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
        /// Source location of the parameter in head.
        #[serde(skip_serializing_if = "Option::is_none")]
        location: Option<SourceSpan>,
    },
    /// A required property was added to an interface or type alias used as a parameter type.
    TypeDefinitionPropertyAdded {
        type_name: String,
        property_name: String,
        file_path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
        /// Source location of the property in head.
        #[serde(skip_serializing_if = "Option::is_none")]
        location: Option<SourceSpan>,
    },
    /// A property was removed from an interface or type alias used as a return type.
    TypeDefinitionPropertyRemoved {
        type_name: String,
        property_name: String,
        file_path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
        /// Source location of the type definition in head.
        #[serde(skip_serializing_if = "Option::is_none")]
        location: Option<SourceSpan>,
    },
    /// A property type changed in an interface or type alias.
    TypeDefinitionPropertyTypeChanged {
        type_name: String,
        property_name: String,
        file_path: String,
        old_type: String,
        new_type: String,
        reason: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
        /// Source location of the property in head.
        #[serde(skip_serializing_if = "Option::is_none")]
        location: Option<SourceSpan>,
    },
    /// An enum member was removed.
    EnumMemberRemoved {
        enum_name: String,
        member_name: String,
        file_path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
        /// Source location of the enum in head.
        #[serde(skip_serializing_if = "Option::is_none")]
        location: Option<SourceSpan>,
    },
    /// An enum member value changed.
    EnumMemberValueChanged {
        enum_name: String,
        member_name: String,
        file_path: String,
        old_value: String,
        new_value: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        package_name: Option<String>,
        /// Source location of the enum member in head.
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
            // Type definition changes don't have a class_name, return the type name instead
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

/// Type alias definition.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TypeAliasDefinition {
    pub name: String,
    pub type_parameters: Vec<TypeParameter>,
    pub resolved_type: ResolvedType,
    /// Source location of the type alias definition (1-based).
    pub span: Option<SourceSpan>,
}

/// Interface definition.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InterfaceDefinition {
    pub name: String,
    pub type_parameters: Vec<TypeParameter>,
    pub properties: Vec<ObjectProperty>,
    pub index_signature: Option<Box<IndexSignature>>,
    pub call_signatures: Vec<FunctionType>,
    pub construct_signatures: Vec<FunctionType>,
    pub extends: Vec<ResolvedType>,
    /// Source location of the interface definition (1-based).
    pub span: Option<SourceSpan>,
}

/// Enum definition.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnumDefinition {
    pub name: String,
    /// Enum members with their optional values.
    /// For string enums: Some(ResolvedType::StringLiteral(...))
    /// For numeric enums: Some(ResolvedType::NumberLiteral(...)) or None for auto-assigned
    pub members: Vec<EnumMember>,
    /// Whether this is a const enum
    pub is_const: bool,
    /// Source location of the enum definition (1-based).
    pub span: Option<SourceSpan>,
}

/// A member of an enum.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnumMember {
    pub name: String,
    /// The value of the enum member, if explicitly specified.
    pub value: Option<ResolvedType>,
    /// Whether the member has an initializer that `value` does not hold.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub computed: bool,
    /// Source location of the enum member (1-based).
    pub span: Option<SourceSpan>,
}

/// Class declaration information for tracking inheritance chains.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClassDeclaration {
    /// Name of the class
    pub name: String,
    /// Name of the superclass (if any)
    pub superclass: Option<String>,
}

/// Import information for tracking cross-file dependencies.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportInfo {
    pub source: String,
    pub kind: ImportKind,
}

impl ImportInfo {
    /// Check if this import brings a name into scope.
    pub fn imports_name(&self, name: &str) -> bool {
        match &self.kind {
            ImportKind::Named { local, .. } => local == name,
            ImportKind::Default { local } => local == name,
            // Namespace imports don't directly import a name (e.g., `import * as ns from '...'`)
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

/// Export information.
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

/// Result of comparison.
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

// Monorepo-specific types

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

/// What a call passes for one parameter.
#[derive(Debug, Clone)]
pub(crate) enum PassedArgument {
    Literal(ResolvedType),
    /// A value of this type. A call that passes it may not use all the type allows.
    Typed(ResolvedType),
    /// Also stands for every argument from a spread on.
    Unknown,
}

/// Call locations use one-based line and column numbers.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RpcCallSite {
    #[serde(skip)]
    pub(crate) arguments: Vec<PassedArgument>,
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
    ClassNotInBase {
        method_name: String,
        class_name: String,
    },
}

impl ForwardsBreakingChange {
    pub fn method_name(&self) -> &str {
        match self {
            ForwardsBreakingChange::SignatureMismatch { method_name, .. }
            | ForwardsBreakingChange::MethodNotInBase { method_name, .. }
            | ForwardsBreakingChange::ClassNotInBase { method_name, .. } => method_name,
        }
    }

    pub fn class_name(&self) -> &str {
        match self {
            ForwardsBreakingChange::SignatureMismatch { class_name, .. }
            | ForwardsBreakingChange::MethodNotInBase { class_name, .. }
            | ForwardsBreakingChange::ClassNotInBase { class_name, .. } => class_name,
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
