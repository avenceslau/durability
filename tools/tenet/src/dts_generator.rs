//! Generator for TypeScript declaration files (.d.ts) from API snapshots.
//!
//! This module generates standard TypeScript declaration files that contain
//! the public API surface of DurableObject and WorkerEntrypoint classes.
//! The generated files are self-contained and can be type-checked with tsc
//! (assuming @cloudflare/workers-types is available).

use crate::type_collector::{CollectedType, TypeDefinition};
use crate::types::{
    ClassDefinition, ClassKind, FunctionSignature, FunctionType, IndexSignature, MethodSignature,
    ObjectProperty, ObjectType, OverloadSignature, Parameter, ResolvedType, TupleElement,
    TypeParameter,
};
use chrono::Utc;
use std::fmt::Write;

/// Generate a .d.ts file from classes and their referenced types.
///
/// The output is a standard TypeScript declaration file with:
/// - A header comment with generation timestamp
/// - Type definitions (interfaces and type aliases) with @source comments
/// - Class declarations with @source comments
///
/// # Arguments
/// * `classes` - The extracted class definitions
/// * `types` - The collected type definitions
/// * `allow_untyped` - If true, emit `unknown` for untyped parameters; otherwise they should have been rejected earlier
pub fn generate_dts(
    classes: &[ClassDefinition],
    types: &[CollectedType],
    allow_untyped: bool,
) -> String {
    let mut output = String::new();

    // Header
    write_header(&mut output);

    // Collect cloudflare:workers imports needed
    let mut cf_imports: std::collections::BTreeSet<&str> = std::collections::BTreeSet::new();
    for class in classes {
        // Check if extends_name is a cloudflare:workers type
        match class.extends_name.as_str() {
            "DurableObject" => {
                cf_imports.insert("DurableObject");
            }
            "WorkerEntrypoint" => {
                cf_imports.insert("WorkerEntrypoint");
            }
            _ => {}
        }
    }

    // Write imports
    if !cf_imports.is_empty() {
        let imports: Vec<&str> = cf_imports.into_iter().collect();
        writeln!(
            output,
            "import {{ {} }} from \"cloudflare:workers\";",
            imports.join(", ")
        )
        .unwrap();
        writeln!(output).unwrap();
    }

    // Group types by source file for better organization
    let mut types_by_file: std::collections::BTreeMap<&str, Vec<&CollectedType>> =
        std::collections::BTreeMap::new();
    for ty in types {
        types_by_file.entry(&ty.source_file).or_default().push(ty);
    }

    // Write type definitions
    if !types.is_empty() {
        writeln!(
            output,
            "// ============================================================================"
        )
        .unwrap();
        writeln!(output, "// Types").unwrap();
        writeln!(
            output,
            "// ============================================================================"
        )
        .unwrap();
        writeln!(output).unwrap();

        for file_types in types_by_file.values() {
            for ty in file_types {
                write_type_definition(&mut output, ty, allow_untyped);
                writeln!(output).unwrap();
            }
        }
    }

    // Group classes by kind
    let mut durable_objects: Vec<&ClassDefinition> = Vec::new();
    let mut worker_entrypoints: Vec<&ClassDefinition> = Vec::new();

    for class in classes {
        match class.extends {
            ClassKind::DurableObject => durable_objects.push(class),
            ClassKind::WorkerEntrypoint => worker_entrypoints.push(class),
        }
    }

    // Write Durable Objects
    if !durable_objects.is_empty() {
        writeln!(
            output,
            "// ============================================================================"
        )
        .unwrap();
        writeln!(output, "// Durable Objects").unwrap();
        writeln!(
            output,
            "// ============================================================================"
        )
        .unwrap();
        writeln!(output).unwrap();

        for class in durable_objects {
            write_class_declaration(&mut output, class, allow_untyped);
            writeln!(output).unwrap();
        }
    }

    // Write Worker Entrypoints
    if !worker_entrypoints.is_empty() {
        writeln!(
            output,
            "// ============================================================================"
        )
        .unwrap();
        writeln!(output, "// Worker Entrypoints").unwrap();
        writeln!(
            output,
            "// ============================================================================"
        )
        .unwrap();
        writeln!(output).unwrap();

        for class in worker_entrypoints {
            write_class_declaration(&mut output, class, allow_untyped);
            writeln!(output).unwrap();
        }
    }

    output
}

fn write_header(out: &mut String) {
    let now = Utc::now().format("%Y-%m-%dT%H:%M:%SZ");
    writeln!(out, "/**").unwrap();
    writeln!(out, " * Tenet API Snapshot").unwrap();
    writeln!(out, " * @generated {}", now).unwrap();
    writeln!(out, " *").unwrap();
    writeln!(
        out,
        " * This file contains the public API surface of Durable Objects and Worker"
    )
    .unwrap();
    writeln!(out, " * Entrypoints for backwards compatibility checking.").unwrap();
    writeln!(out, " *").unwrap();
    writeln!(out, " * DO NOT EDIT - Generated by tenet").unwrap();
    writeln!(out, " */").unwrap();
    writeln!(out).unwrap();
}

fn write_type_definition(out: &mut String, ty: &CollectedType, allow_untyped: bool) {
    // Write @source or @package comment depending on whether it's from an external package
    if let Some(pkg) = &ty.package_name {
        writeln!(out, "/** @package {} */", pkg).unwrap();
    } else {
        writeln!(out, "/** @source {} */", ty.source_file).unwrap();
    }

    match &ty.definition {
        TypeDefinition::TypeAlias {
            type_parameters,
            resolved_type,
        } => {
            write!(out, "export type {}", ty.name).unwrap();
            write_type_parameters(out, type_parameters);
            writeln!(out, " = {};", format_type(resolved_type)).unwrap();
        }
        TypeDefinition::Interface {
            type_parameters,
            properties,
            index_signature,
            call_signatures,
            construct_signatures,
            extends,
        } => {
            write!(out, "export interface {}", ty.name).unwrap();
            write_type_parameters(out, type_parameters);

            if !extends.is_empty() {
                write!(out, " extends {}", extends.join(", ")).unwrap();
            }

            writeln!(out, " {{").unwrap();

            // Write call signatures
            for sig in call_signatures {
                write!(out, "  ").unwrap();
                write_call_signature(out, sig, allow_untyped);
                writeln!(out, ";").unwrap();
            }

            // Write construct signatures
            for sig in construct_signatures {
                write!(out, "  new").unwrap();
                write_call_signature(out, sig, allow_untyped);
                writeln!(out, ";").unwrap();
            }

            // Write index signature
            if let Some(idx) = index_signature {
                write_index_signature(out, idx, "  ");
            }

            // Write properties
            for prop in properties {
                write_property(out, prop, "  ");
            }

            writeln!(out, "}}").unwrap();
        }
        TypeDefinition::Enum { members, is_const } => {
            if *is_const {
                write!(out, "export const enum {} {{", ty.name).unwrap();
            } else {
                write!(out, "export enum {} {{", ty.name).unwrap();
            }

            if members.is_empty() {
                writeln!(out, "}}").unwrap();
            } else {
                writeln!(out).unwrap();
                for (i, member) in members.iter().enumerate() {
                    write!(out, "  {}", member.name).unwrap();
                    if let Some(value) = &member.value {
                        write!(out, " = {}", format_type(value)).unwrap();
                    }
                    if i < members.len() - 1 {
                        writeln!(out, ",").unwrap();
                    } else {
                        writeln!(out).unwrap();
                    }
                }
                writeln!(out, "}}").unwrap();
            }
        }
    }
}

fn write_class_declaration(out: &mut String, class: &ClassDefinition, allow_untyped: bool) {
    // Write @source comment
    writeln!(out, "/** @source {} */", class.file_path).unwrap();

    writeln!(
        out,
        "export declare class {} extends {} {{",
        class.name, class.extends_name
    )
    .unwrap();

    for method in &class.methods {
        write_method_declaration(out, method, "  ", allow_untyped);
    }

    writeln!(out, "}}").unwrap();
}

fn write_method_declaration(
    out: &mut String,
    method: &MethodSignature,
    indent: &str,
    allow_untyped: bool,
) {
    // Write overloads first
    for overload in &method.overloads {
        write!(out, "{}", indent).unwrap();
        if method.is_static {
            write!(out, "static ").unwrap();
        }
        write!(out, "{}", method.name).unwrap();
        write_overload_signature(out, overload, allow_untyped);
        writeln!(out, ";").unwrap();
    }

    // Write implementation signature
    if let Some(impl_sig) = &method.implementation {
        write!(out, "{}", indent).unwrap();
        if method.is_static {
            write!(out, "static ").unwrap();
        }
        write!(out, "{}", method.name).unwrap();
        write_function_signature_with_async(out, impl_sig, method.is_async, allow_untyped);
        writeln!(out, ";").unwrap();
    }
}

fn write_function_signature_with_async(
    out: &mut String,
    sig: &FunctionSignature,
    is_async: bool,
    allow_untyped: bool,
) {
    write_type_parameters(out, &sig.type_parameters);
    write!(out, "(").unwrap();
    write_parameters(out, &sig.parameters, allow_untyped);
    write!(out, ")").unwrap();

    if let Some(ret) = &sig.return_type {
        write!(out, ": {}", format_type(ret)).unwrap();
    } else if is_async {
        // Async functions without explicit return type return Promise<void>
        write!(out, ": Promise<void>").unwrap();
    } else {
        // Non-async functions without explicit return type return void
        write!(out, ": void").unwrap();
    }
}

fn write_overload_signature(out: &mut String, sig: &OverloadSignature, allow_untyped: bool) {
    write_type_parameters(out, &sig.type_parameters);
    write!(out, "(").unwrap();
    write_parameters(out, &sig.parameters, allow_untyped);
    write!(out, ")").unwrap();

    if let Some(ret) = &sig.return_type {
        write!(out, ": {}", format_type(ret)).unwrap();
    }
}

fn write_call_signature(out: &mut String, sig: &FunctionType, allow_untyped: bool) {
    write_type_parameters(out, &sig.type_parameters);
    write!(out, "(").unwrap();
    write_parameters(out, &sig.parameters, allow_untyped);
    write!(out, ")").unwrap();

    if let Some(ret) = &sig.return_type {
        write!(out, ": {}", format_type(ret)).unwrap();
    }
}

fn write_type_parameters(out: &mut String, params: &[TypeParameter]) {
    if params.is_empty() {
        return;
    }

    write!(out, "<").unwrap();
    for (i, param) in params.iter().enumerate() {
        if i > 0 {
            write!(out, ", ").unwrap();
        }
        write!(out, "{}", param.name).unwrap();
        if let Some(constraint) = &param.constraint {
            write!(out, " extends {}", format_type(constraint)).unwrap();
        }
        if let Some(default) = &param.default {
            write!(out, " = {}", format_type(default)).unwrap();
        }
    }
    write!(out, ">").unwrap();
}

fn write_parameters(out: &mut String, params: &[Parameter], allow_untyped: bool) {
    for (i, param) in params.iter().enumerate() {
        if i > 0 {
            write!(out, ", ").unwrap();
        }
        if param.rest {
            write!(out, "...").unwrap();
        }
        write!(out, "{}", param.name).unwrap();
        if param.optional {
            write!(out, "?").unwrap();
        }
        if let Some(ty) = &param.type_ {
            write!(out, ": {}", format_type(ty)).unwrap();
        } else if allow_untyped {
            // Emit unknown for untyped parameters when --allow-untyped is set
            write!(out, ": unknown").unwrap();
        }
    }
}

fn write_property(out: &mut String, prop: &ObjectProperty, indent: &str) {
    write!(out, "{}", indent).unwrap();
    if prop.readonly {
        write!(out, "readonly ").unwrap();
    }
    write!(out, "{}", prop.name).unwrap();
    if prop.optional {
        write!(out, "?").unwrap();
    }
    writeln!(out, ": {};", format_type(&prop.type_)).unwrap();
}

fn write_index_signature(out: &mut String, idx: &IndexSignature, indent: &str) {
    write!(out, "{}", indent).unwrap();
    if idx.readonly {
        write!(out, "readonly ").unwrap();
    }
    writeln!(
        out,
        "[key: {}]: {};",
        format_type(&idx.key_type),
        format_type(&idx.value_type)
    )
    .unwrap();
}

const FORMAT_TYPE_MAX_DEPTH: usize = 64;

/// Format a ResolvedType as TypeScript syntax.
pub fn format_type(ty: &ResolvedType) -> String {
    format_type_with_depth(ty, 0)
}

fn format_type_with_depth(ty: &ResolvedType, depth: usize) -> String {
    if depth > FORMAT_TYPE_MAX_DEPTH {
        tracing::warn!("format_type depth limit ({FORMAT_TYPE_MAX_DEPTH}) exceeded, truncating");
        return match ty {
            ResolvedType::Named { name, .. } => name.clone(),
            ResolvedType::TypeReference { name, .. } => name.clone(),
            _ => "any /* circular */".to_string(),
        };
    }

    let d = depth + 1;
    match ty {
        ResolvedType::String => "string".to_string(),
        ResolvedType::Number => "number".to_string(),
        ResolvedType::Boolean => "boolean".to_string(),
        ResolvedType::Null => "null".to_string(),
        ResolvedType::Undefined => "undefined".to_string(),
        ResolvedType::Void => "void".to_string(),
        ResolvedType::Never => "never".to_string(),
        ResolvedType::Any | ResolvedType::InferredAny => "any".to_string(),
        ResolvedType::Unknown => "unknown".to_string(),
        ResolvedType::BigInt => "bigint".to_string(),
        ResolvedType::Symbol => "symbol".to_string(),
        ResolvedType::This => "this".to_string(),

        ResolvedType::Array(inner) => {
            format!("{}[]", format_type_with_parens_depth(inner, d))
        }

        ResolvedType::Tuple(elements) => {
            let elems: Vec<String> = elements
                .iter()
                .map(|e| format_tuple_element_depth(e, d))
                .collect();
            format!("[{}]", elems.join(", "))
        }

        ResolvedType::Union(types) => {
            let parts: Vec<String> = types.iter().map(|t| format_type_with_depth(t, d)).collect();
            parts.join(" | ")
        }

        ResolvedType::Intersection(types) => {
            let parts: Vec<String> = types
                .iter()
                .map(|t| format_type_with_parens_depth(t, d))
                .collect();
            parts.join(" & ")
        }

        ResolvedType::Object(obj) => format_object_type_depth(obj, d),

        ResolvedType::Function(func) => format_function_type_depth(func, d),

        ResolvedType::TypeReference {
            name,
            type_arguments,
        } => {
            if type_arguments.is_empty() {
                name.clone()
            } else {
                let args: Vec<String> = type_arguments
                    .iter()
                    .map(|t| format_type_with_depth(t, d))
                    .collect();
                format!("{}<{}>", name, args.join(", "))
            }
        }

        ResolvedType::StringLiteral(s) => format!("\"{}\"", escape_string(s)),
        ResolvedType::NumberLiteral(n) => n.clone(),
        ResolvedType::BooleanLiteral(b) => b.to_string(),

        ResolvedType::Promise(inner) => {
            format!("Promise<{}>", format_type_with_depth(inner, d))
        }

        ResolvedType::Conditional {
            check_type,
            extends_type,
            true_type,
            false_type,
        } => {
            format!(
                "{} extends {} ? {} : {}",
                format_type_with_depth(check_type, d),
                format_type_with_depth(extends_type, d),
                format_type_with_depth(true_type, d),
                format_type_with_depth(false_type, d)
            )
        }

        ResolvedType::Mapped {
            type_parameter,
            constraint,
            name_type,
            template_type,
            readonly,
            optional,
        } => {
            let mut result = String::from("{ ");
            result.push_str(match readonly {
                Some(true) => "readonly ",
                Some(false) => "-readonly ",
                None => "",
            });
            result.push_str(&format!(
                "[{} in {}",
                type_parameter,
                format_type_with_depth(constraint, d)
            ));
            if let Some(name_type) = name_type {
                result.push_str(&format!(" as {}", format_type_with_depth(name_type, d)));
            }
            result.push(']');
            result.push_str(match optional {
                Some(true) => "?",
                Some(false) => "-?",
                None => "",
            });
            result.push_str(&format!(
                ": {} }}",
                format_type_with_depth(template_type, d)
            ));
            result
        }

        ResolvedType::IndexAccess {
            object_type,
            index_type,
        } => {
            format!(
                "{}[{}]",
                format_type_with_depth(object_type, d),
                format_type_with_depth(index_type, d)
            )
        }

        ResolvedType::KeyOf(inner) => {
            format!("keyof {}", format_type_with_parens_depth(inner, d))
        }

        ResolvedType::TypeOf(name) => format!("typeof {}", name),

        ResolvedType::Infer(name) => format!("infer {}", name),

        ResolvedType::TemplateLiteral { quasis, types } => {
            let mut result = String::from("`");
            for (i, quasi) in quasis.iter().enumerate() {
                result.push_str(quasi);
                if i < types.len() {
                    result.push_str(&format!("${{{}}}", format_type_with_depth(&types[i], d)));
                }
            }
            result.push('`');
            result
        }

        ResolvedType::Readonly(inner) => {
            format!("Readonly<{}>", format_type_with_depth(inner, d))
        }

        ResolvedType::Named {
            name,
            type_arguments,
            resolved,
        } => {
            // For named types with complex names like "z.infer" that were resolved to a structural type,
            // output the resolved structure since these are type alias definitions.
            // For simple names like "User", output just the name since the type definition
            // will be included separately and we want to preserve the reference.
            //
            // For utility types (Omit, Pick) that have been resolved to a structural type,
            // we should output the resolved structure since they filter/select properties.
            //
            // Note: We deliberately keep these utility types unexpanded for readability:
            // - Record<K, V>: the type checker returns the definition, not expanded form
            // - Partial<T>, Required<T>, Readonly<T>: more readable as-is
            // - Other utility types: kept as-is for clarity
            let is_complex_name = name.contains('.') || name.contains('<');
            let is_expandable_utility_type = matches!(name.as_str(), "Omit" | "Pick");
            let should_expand = (is_complex_name || is_expandable_utility_type)
                && !matches!(resolved.as_ref(), ResolvedType::TypeReference { .. });

            if should_expand {
                // Complex/utility type resolved to a structural type - output the resolved structure
                format_type_with_depth(resolved, d)
            } else if type_arguments.is_empty() {
                name.clone()
            } else {
                let args: Vec<String> = type_arguments
                    .iter()
                    .map(|t| format_type_with_depth(t, d))
                    .collect();
                format!("{}<{}>", name, args.join(", "))
            }
        }
    }
}

/// Format a type, wrapping in parentheses if it's a union or intersection.
fn format_type_with_parens_depth(ty: &ResolvedType, depth: usize) -> String {
    match ty {
        ResolvedType::Union(_) | ResolvedType::Intersection(_) | ResolvedType::Function(_) => {
            format!("({})", format_type_with_depth(ty, depth))
        }
        _ => format_type_with_depth(ty, depth),
    }
}

fn format_tuple_element_depth(elem: &TupleElement, depth: usize) -> String {
    let mut result = String::new();

    if let Some(label) = &elem.label {
        result.push_str(label);
        if elem.optional {
            result.push('?');
        }
        result.push_str(": ");
    }

    if elem.rest {
        result.push_str("...");
    }

    result.push_str(&format_type_with_depth(&elem.type_, depth));

    if elem.optional && elem.label.is_none() {
        result.push('?');
    }

    result
}

fn format_object_type_depth(obj: &ObjectType, depth: usize) -> String {
    if obj.properties.is_empty()
        && obj.index_signature.is_none()
        && obj.call_signatures.is_empty()
        && obj.construct_signatures.is_empty()
    {
        return "{}".to_string();
    }

    let mut parts = Vec::new();

    // Call signatures
    for sig in &obj.call_signatures {
        parts.push(format_function_type_depth(sig, depth));
    }

    // Construct signatures
    for sig in &obj.construct_signatures {
        parts.push(format!("new {}", format_function_type_depth(sig, depth)));
    }

    // Index signature
    if let Some(idx) = &obj.index_signature {
        let readonly = if idx.readonly { "readonly " } else { "" };
        parts.push(format!(
            "{}[key: {}]: {}",
            readonly,
            format_type_with_depth(&idx.key_type, depth),
            format_type_with_depth(&idx.value_type, depth)
        ));
    }

    // Properties
    for prop in &obj.properties {
        let readonly = if prop.readonly { "readonly " } else { "" };
        let optional = if prop.optional { "?" } else { "" };
        parts.push(format!(
            "{}{}{}: {}",
            readonly,
            prop.name,
            optional,
            format_type_with_depth(&prop.type_, depth)
        ));
    }

    format!("{{ {} }}", parts.join("; "))
}

fn format_function_type_depth(func: &FunctionType, depth: usize) -> String {
    let mut result = String::new();

    // Type parameters
    if !func.type_parameters.is_empty() {
        result.push('<');
        let params: Vec<String> = func
            .type_parameters
            .iter()
            .map(|tp| {
                let mut s = tp.name.clone();
                if let Some(constraint) = &tp.constraint {
                    s.push_str(&format!(
                        " extends {}",
                        format_type_with_depth(constraint, depth)
                    ));
                }
                if let Some(default) = &tp.default {
                    s.push_str(&format!(" = {}", format_type_with_depth(default, depth)));
                }
                s
            })
            .collect();
        result.push_str(&params.join(", "));
        result.push('>');
    }

    // Parameters
    result.push('(');
    let params: Vec<String> = func
        .parameters
        .iter()
        .map(|p| {
            let mut s = String::new();
            if p.rest {
                s.push_str("...");
            }
            s.push_str(&p.name);
            if p.optional {
                s.push('?');
            }
            if let Some(ty) = &p.type_ {
                s.push_str(&format!(": {}", format_type_with_depth(ty, depth)));
            }
            s
        })
        .collect();
    result.push_str(&params.join(", "));
    result.push(')');

    // Return type
    result.push_str(" => ");
    if let Some(ret) = &func.return_type {
        result.push_str(&format_type_with_depth(ret, depth));
    } else {
        result.push_str("void");
    }

    result
}

fn escape_string(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
        .replace('\r', "\\r")
        .replace('\t', "\\t")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_format_primitive_types() {
        assert_eq!(format_type(&ResolvedType::String), "string");
        assert_eq!(format_type(&ResolvedType::Number), "number");
        assert_eq!(format_type(&ResolvedType::Boolean), "boolean");
        assert_eq!(format_type(&ResolvedType::Null), "null");
        assert_eq!(format_type(&ResolvedType::Undefined), "undefined");
        assert_eq!(format_type(&ResolvedType::Void), "void");
        assert_eq!(format_type(&ResolvedType::Any), "any");
        assert_eq!(format_type(&ResolvedType::Unknown), "unknown");
    }

    #[test]
    fn test_format_array() {
        let arr = ResolvedType::Array(Box::new(ResolvedType::String));
        assert_eq!(format_type(&arr), "string[]");

        // Union in array should have parens
        let union_arr = ResolvedType::Array(Box::new(ResolvedType::Union(vec![
            ResolvedType::String,
            ResolvedType::Number,
        ])));
        assert_eq!(format_type(&union_arr), "(string | number)[]");
    }

    #[test]
    fn test_format_union() {
        let union = ResolvedType::Union(vec![
            ResolvedType::String,
            ResolvedType::Number,
            ResolvedType::Null,
        ]);
        assert_eq!(format_type(&union), "string | number | null");
    }

    #[test]
    fn test_format_promise() {
        let promise = ResolvedType::Promise(Box::new(ResolvedType::String));
        assert_eq!(format_type(&promise), "Promise<string>");
    }

    #[test]
    fn test_format_type_reference() {
        let simple = ResolvedType::TypeReference {
            name: "UserData".to_string(),
            type_arguments: vec![],
        };
        assert_eq!(format_type(&simple), "UserData");

        let generic = ResolvedType::TypeReference {
            name: "Map".to_string(),
            type_arguments: vec![ResolvedType::String, ResolvedType::Number],
        };
        assert_eq!(format_type(&generic), "Map<string, number>");
    }

    #[test]
    fn test_format_string_literal() {
        let lit = ResolvedType::StringLiteral("hello".to_string());
        assert_eq!(format_type(&lit), "\"hello\"");

        let escaped = ResolvedType::StringLiteral("hello\nworld".to_string());
        assert_eq!(format_type(&escaped), "\"hello\\nworld\"");
    }

    #[test]
    fn test_generate_simple_class() {
        let classes = vec![ClassDefinition {
            name: "TestDO".to_string(),
            file_path: "src/test.ts".to_string(),
            extends: ClassKind::DurableObject,
            extends_name: "DurableObject".to_string(),
            methods: vec![MethodSignature {
                name: "getData".to_string(),
                is_static: false,
                is_async: true,
                type_parameters: vec![],
                overloads: vec![],
                implementation: Some(FunctionSignature {
                    type_parameters: vec![],
                    parameters: vec![Parameter {
                        name: "id".to_string(),
                        type_: Some(ResolvedType::String),
                        optional: false,
                        rest: false,
                        span: None,
                    }],
                    return_type: Some(Box::new(ResolvedType::Promise(Box::new(
                        ResolvedType::String,
                    )))),
                    span: None,
                }),
                span: None,
            }],
            span: None,
        }];

        let output = generate_dts(&classes, &[], false);

        assert!(output.contains("Tenet API Snapshot"));
        assert!(output.contains("@generated"));
        assert!(output.contains("import { DurableObject } from \"cloudflare:workers\";"));
        assert!(output.contains("/** @source src/test.ts */"));
        assert!(output.contains("export declare class TestDO extends DurableObject"));
        assert!(output.contains("getData(id: string): Promise<string>;"));
    }
}
