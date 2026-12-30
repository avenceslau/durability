//! TypeScript type string parser.
//!
//! This module parses TypeScript type strings (as returned by LSP hover)
//! into `ResolvedType` structures for comparison.

use crate::dts_parser::parse_dts_source;
use crate::types::{ResolvedType, TypeAliasDefinition, TypeParameter};
use std::path::Path;

/// Extract the type portion from an LSP hover response.
///
/// Hover responses have formats like:
/// - `(property) foo: { id: string }`
/// - `const bar: number`
/// - `type Alias = { ... }`
/// - `let x: string`
/// - `function foo(): void`
///
/// This extracts just the type part after the `:` or `=`.
pub fn extract_type_from_hover(hover: &str) -> Option<&str> {
    let hover = hover.trim();

    // Handle "(alias) type Alias = Type" format (common from type checker hover)
    if hover.starts_with("(alias) type ") {
        if let Some(eq_pos) = hover.find(" = ") {
            return Some(hover[eq_pos + 3..].trim());
        }
    }

    // Handle "type Alias = Type" format
    if hover.starts_with("type ") {
        if let Some(eq_pos) = hover.find(" = ") {
            return Some(hover[eq_pos + 3..].trim());
        }
    }

    // Handle "interface Name { ... }" format - return the whole object part
    // But if there's no body (just "interface Name" or "interface Name<T>"),
    // return None to fall back to oxc resolution
    if hover.starts_with("interface ") || hover.starts_with("(alias) interface ") {
        if let Some(brace_pos) = hover.find('{') {
            return Some(hover[brace_pos..].trim());
        }
        // No body found - this is just a type reference, not a resolved type
        return None;
    }

    // Handle "(property) name: Type" format
    if hover.starts_with("(property)") || hover.starts_with("(method)") {
        if let Some(colon_pos) = hover.find(": ") {
            return Some(hover[colon_pos + 2..].trim());
        }
    }

    // Handle "const/let/var name: Type" format
    for prefix in ["const ", "let ", "var "] {
        if hover.starts_with(prefix) {
            if let Some(colon_pos) = hover.find(": ") {
                return Some(hover[colon_pos + 2..].trim());
            }
        }
    }

    // Handle "function name(): Type" format
    if hover.starts_with("function ") {
        // Find the return type after the closing paren
        if let Some(paren_pos) = hover.rfind("): ") {
            return Some(hover[paren_pos + 3..].trim());
        }
    }

    // Handle "class Name" - return as type reference
    if let Some(name_part) = hover.strip_prefix("class ") {
        let name_part = name_part.trim();
        // Extract just the class name (before any extends/implements)
        let name = name_part
            .split_whitespace()
            .next()
            .unwrap_or(name_part)
            .trim();
        return Some(name);
    }

    // If we find a colon somewhere, assume it's "name: Type" format
    if let Some(colon_pos) = hover.find(": ") {
        return Some(hover[colon_pos + 2..].trim());
    }

    // If nothing else matches, return the whole thing (might be just a type)
    if !hover.is_empty() {
        Some(hover)
    } else {
        None
    }
}

/// Extract the return type from a method hover response.
///
/// Method hover responses have the format:
/// `(method) ClassName.methodName(param: Type, ...): ReturnType`
///
/// This extracts just the return type part after the last `): `.
///
/// # Examples
/// - `(method) MyClass.fetch(request: Request): Promise<Response>` -> `Promise<Response>`
/// - `(method) MyClass.noReturn(): Promise<void>` -> `Promise<void>`
/// - `(method) MyClass.sync(): number` -> `number`
pub fn extract_return_type_from_method_hover(hover: &str) -> Option<&str> {
    let hover = hover.trim();

    // Must start with (method)
    if !hover.starts_with("(method)") {
        return None;
    }

    // Find the return type after the closing paren of the parameter list
    // We need to find the last "): " to handle nested generics/functions in params
    if let Some(paren_pos) = hover.rfind("): ") {
        return Some(hover[paren_pos + 3..].trim());
    }

    None
}

/// Parse `type Name<T, U = X> = Body`. The checker shows this for `Name<A, B>` too, without
/// applying the arguments.
pub(crate) fn parse_generic_alias(hover: &str) -> Option<(Vec<TypeParameter>, ResolvedType)> {
    let hover = hover.trim();
    let hover = hover.strip_prefix("(alias) ").unwrap_or(hover);
    if !hover.starts_with("type ") {
        return None;
    }
    let alias = parse_alias(hover)?;
    (!alias.type_parameters.is_empty()).then_some((alias.type_parameters, alias.resolved_type))
}

/// Parse `function name(a: A): B` as the type of the function itself.
pub(crate) fn parse_function_hover(hover: &str) -> Option<ResolvedType> {
    let hover = hover.trim();
    let hover = hover.strip_prefix("(alias) ").unwrap_or(hover);
    let declaration = hover.strip_prefix("function ")?;
    let signature = &declaration[declaration.find(['(', '<'])?..];
    match parse_type_string(&format!("{{ {signature} }}")) {
        ResolvedType::Object(mut object) if object.call_signatures.len() == 1 => Some(
            ResolvedType::Function(Box::new(object.call_signatures.remove(0))),
        ),
        _ => None,
    }
}

/// Parse a TypeScript type string into a ResolvedType.
///
/// Text that is not valid TypeScript, such as a truncated type, becomes a
/// `TypeReference` with the original string as the name.
pub fn parse_type_string(input: &str) -> ResolvedType {
    let input = input.trim();
    if input.is_empty() {
        return ResolvedType::Unknown;
    }
    match parse_alias(&format!("type _ = {input}")) {
        Some(alias) => alias.resolved_type,
        None => ResolvedType::TypeReference {
            name: input.to_string(),
            type_arguments: Vec::new(),
        },
    }
}

fn parse_alias(declaration: &str) -> Option<TypeAliasDefinition> {
    let parsed = parse_dts_source(declaration, Path::new("hover.d.ts"))?;
    parsed.type_aliases.into_values().next()
}

#[cfg(test)]
mod tests {
    use super::*;

    // ========================================================================
    // Primitives
    // ========================================================================

    #[test]
    fn test_parse_primitive_string() {
        assert_eq!(parse_type_string("string"), ResolvedType::String);
    }

    #[test]
    fn test_parse_primitive_number() {
        assert_eq!(parse_type_string("number"), ResolvedType::Number);
    }

    #[test]
    fn test_parse_primitive_boolean() {
        assert_eq!(parse_type_string("boolean"), ResolvedType::Boolean);
    }

    #[test]
    fn test_parse_primitive_null() {
        assert_eq!(parse_type_string("null"), ResolvedType::Null);
    }

    #[test]
    fn test_parse_primitive_undefined() {
        assert_eq!(parse_type_string("undefined"), ResolvedType::Undefined);
    }

    #[test]
    fn test_parse_primitive_void() {
        assert_eq!(parse_type_string("void"), ResolvedType::Void);
    }

    #[test]
    fn test_parse_primitive_never() {
        assert_eq!(parse_type_string("never"), ResolvedType::Never);
    }

    #[test]
    fn test_parse_primitive_any() {
        assert_eq!(parse_type_string("any"), ResolvedType::Any);
    }

    #[test]
    fn test_parse_primitive_unknown() {
        assert_eq!(parse_type_string("unknown"), ResolvedType::Unknown);
    }

    #[test]
    fn test_parse_primitive_bigint() {
        assert_eq!(parse_type_string("bigint"), ResolvedType::BigInt);
    }

    #[test]
    fn test_parse_primitive_symbol() {
        assert_eq!(parse_type_string("symbol"), ResolvedType::Symbol);
    }

    // ========================================================================
    // Literals
    // ========================================================================

    #[test]
    fn test_parse_string_literal() {
        assert_eq!(
            parse_type_string("\"hello\""),
            ResolvedType::StringLiteral("hello".to_string())
        );
    }

    #[test]
    fn test_parse_string_literal_single_quote() {
        assert_eq!(
            parse_type_string("'world'"),
            ResolvedType::StringLiteral("world".to_string())
        );
    }

    #[test]
    fn test_parse_number_literal() {
        assert_eq!(
            parse_type_string("42"),
            ResolvedType::NumberLiteral("42".to_string())
        );
    }

    #[test]
    fn test_parse_negative_number_literal() {
        assert_eq!(
            parse_type_string("-3.14"),
            ResolvedType::NumberLiteral("-3.14".to_string())
        );
    }

    #[test]
    fn test_parse_boolean_literal_true() {
        assert_eq!(
            parse_type_string("true"),
            ResolvedType::BooleanLiteral(true)
        );
    }

    #[test]
    fn test_parse_boolean_literal_false() {
        assert_eq!(
            parse_type_string("false"),
            ResolvedType::BooleanLiteral(false)
        );
    }

    // ========================================================================
    // Arrays
    // ========================================================================

    #[test]
    fn test_parse_array_suffix() {
        assert_eq!(
            parse_type_string("string[]"),
            ResolvedType::Array(Box::new(ResolvedType::String))
        );
    }

    #[test]
    fn test_parse_array_generic() {
        assert_eq!(
            parse_type_string("Array<number>"),
            ResolvedType::Array(Box::new(ResolvedType::Number))
        );
    }

    #[test]
    fn test_parse_nested_array() {
        assert_eq!(
            parse_type_string("string[][]"),
            ResolvedType::Array(Box::new(ResolvedType::Array(Box::new(
                ResolvedType::String
            ))))
        );
    }

    // ========================================================================
    // Unions and Intersections
    // ========================================================================

    #[test]
    fn test_parse_union() {
        assert_eq!(
            parse_type_string("string | number"),
            ResolvedType::Union(vec![ResolvedType::String, ResolvedType::Number])
        );
    }

    #[test]
    fn test_parse_union_three() {
        assert_eq!(
            parse_type_string("string | number | boolean"),
            ResolvedType::Union(vec![
                ResolvedType::String,
                ResolvedType::Number,
                ResolvedType::Boolean
            ])
        );
    }

    #[test]
    fn test_parse_intersection() {
        match parse_type_string("A & B") {
            ResolvedType::Intersection(types) => {
                assert_eq!(types.len(), 2);
            }
            other => panic!("Expected intersection, got {:?}", other),
        }
    }

    // ========================================================================
    // Objects
    // ========================================================================

    #[test]
    fn test_parse_empty_object() {
        let result = parse_type_string("{}");
        match result {
            ResolvedType::Object(obj) => {
                assert!(obj.properties.is_empty());
            }
            other => panic!("Expected object, got {:?}", other),
        }
    }

    #[test]
    fn test_parse_object_single_property() {
        let result = parse_type_string("{ id: string }");
        match result {
            ResolvedType::Object(obj) => {
                assert_eq!(obj.properties.len(), 1);
                assert_eq!(obj.properties[0].name, "id");
                assert_eq!(obj.properties[0].type_, ResolvedType::String);
                assert!(!obj.properties[0].optional);
            }
            other => panic!("Expected object, got {:?}", other),
        }
    }

    #[test]
    fn test_parse_object_optional_property() {
        let result = parse_type_string("{ name?: string }");
        match result {
            ResolvedType::Object(obj) => {
                assert_eq!(obj.properties.len(), 1);
                assert_eq!(obj.properties[0].name, "name");
                assert!(obj.properties[0].optional);
            }
            other => panic!("Expected object, got {:?}", other),
        }
    }

    #[test]
    fn test_parse_object_multiple_properties() {
        let result = parse_type_string("{ id: string; name: string; age?: number }");
        match result {
            ResolvedType::Object(obj) => {
                assert_eq!(obj.properties.len(), 3);
                assert_eq!(obj.properties[0].name, "id");
                assert_eq!(obj.properties[1].name, "name");
                assert_eq!(obj.properties[2].name, "age");
                assert!(obj.properties[2].optional);
            }
            other => panic!("Expected object, got {:?}", other),
        }
    }

    #[test]
    fn test_parse_object_indexed_access_property() {
        let result = parse_type_string(
            "{ hint?: (typeof HINTS)[number]; verbose?: boolean; [key: string]: unknown }",
        );
        match result {
            ResolvedType::Object(obj) => {
                let names: Vec<_> = obj.properties.iter().map(|p| p.name.as_str()).collect();
                assert_eq!(names, ["hint", "verbose"]);
                assert!(obj.index_signature.is_some());
                assert_eq!(
                    obj.properties[0].type_,
                    ResolvedType::IndexAccess {
                        object_type: Box::new(ResolvedType::TypeOf("HINTS".to_string())),
                        index_type: Box::new(ResolvedType::Number),
                    }
                );
            }
            other => panic!("Expected object, got {:?}", other),
        }
    }

    #[test]
    fn test_parse_object_readonly() {
        let result = parse_type_string("{ readonly id: string }");
        match result {
            ResolvedType::Object(obj) => {
                assert_eq!(obj.properties.len(), 1);
                assert!(obj.properties[0].readonly);
            }
            other => panic!("Expected object, got {:?}", other),
        }
    }

    // ========================================================================
    // Tuples
    // ========================================================================

    #[test]
    fn test_parse_tuple() {
        let result = parse_type_string("[string, number]");
        match result {
            ResolvedType::Tuple(elements) => {
                assert_eq!(elements.len(), 2);
                assert_eq!(elements[0].type_, ResolvedType::String);
                assert_eq!(elements[1].type_, ResolvedType::Number);
            }
            other => panic!("Expected tuple, got {:?}", other),
        }
    }

    #[test]
    fn test_parse_tuple_labeled() {
        let result = parse_type_string("[name: string, age: number]");
        match result {
            ResolvedType::Tuple(elements) => {
                assert_eq!(elements.len(), 2);
                assert_eq!(elements[0].label, Some("name".to_string()));
                assert_eq!(elements[1].label, Some("age".to_string()));
            }
            other => panic!("Expected tuple, got {:?}", other),
        }
    }

    // ========================================================================
    // Functions
    // ========================================================================

    #[test]
    fn test_parse_function_type() {
        let result = parse_type_string("(x: string) => number");
        match result {
            ResolvedType::Function(func) => {
                assert_eq!(func.parameters.len(), 1);
                assert_eq!(func.parameters[0].name, "x");
                assert_eq!(func.return_type, Some(Box::new(ResolvedType::Number)));
            }
            other => panic!("Expected function, got {:?}", other),
        }
    }

    #[test]
    fn test_parse_function_no_params() {
        let result = parse_type_string("() => void");
        match result {
            ResolvedType::Function(func) => {
                assert!(func.parameters.is_empty());
                assert_eq!(func.return_type, Some(Box::new(ResolvedType::Void)));
            }
            other => panic!("Expected function, got {:?}", other),
        }
    }

    #[test]
    fn test_parse_function_optional_param() {
        let result = parse_type_string("(x?: string) => void");
        match result {
            ResolvedType::Function(func) => {
                assert_eq!(func.parameters.len(), 1);
                assert!(func.parameters[0].optional);
            }
            other => panic!("Expected function, got {:?}", other),
        }
    }

    #[test]
    fn test_parse_function_rest_param() {
        let result = parse_type_string("(...args: string[]) => void");
        match result {
            ResolvedType::Function(func) => {
                assert_eq!(func.parameters.len(), 1);
                assert!(func.parameters[0].rest);
            }
            other => panic!("Expected function, got {:?}", other),
        }
    }

    // ========================================================================
    // Type References
    // ========================================================================

    #[test]
    fn test_parse_type_reference() {
        let result = parse_type_string("User");
        match result {
            ResolvedType::TypeReference {
                name,
                type_arguments,
            } => {
                assert_eq!(name, "User");
                assert!(type_arguments.is_empty());
            }
            other => panic!("Expected type reference, got {:?}", other),
        }
    }

    #[test]
    fn test_parse_type_reference_with_args() {
        let result = parse_type_string("Map<string, number>");
        match result {
            ResolvedType::TypeReference {
                name,
                type_arguments,
            } => {
                assert_eq!(name, "Map");
                assert_eq!(type_arguments.len(), 2);
                assert_eq!(type_arguments[0], ResolvedType::String);
                assert_eq!(type_arguments[1], ResolvedType::Number);
            }
            other => panic!("Expected type reference, got {:?}", other),
        }
    }

    #[test]
    fn test_parse_promise() {
        let result = parse_type_string("Promise<string>");
        match result {
            ResolvedType::Promise(inner) => {
                assert_eq!(*inner, ResolvedType::String);
            }
            other => panic!("Expected promise, got {:?}", other),
        }
    }

    // ========================================================================
    // Hover Extraction
    // ========================================================================

    #[test]
    fn test_extract_const() {
        assert_eq!(extract_type_from_hover("const x: string"), Some("string"));
    }

    #[test]
    fn test_extract_property() {
        assert_eq!(
            extract_type_from_hover("(property) foo: { id: string }"),
            Some("{ id: string }")
        );
    }

    #[test]
    fn test_extract_type_alias() {
        assert_eq!(
            extract_type_from_hover("type User = { name: string }"),
            Some("{ name: string }")
        );
    }

    #[test]
    fn test_extract_let() {
        assert_eq!(extract_type_from_hover("let y: number"), Some("number"));
    }

    #[test]
    fn test_extract_return_type_from_method() {
        assert_eq!(
            extract_return_type_from_method_hover(
                "(method) MyClass.fetch(request: Request): Promise<Response>"
            ),
            Some("Promise<Response>")
        );
        assert_eq!(
            extract_return_type_from_method_hover("(method) MyClass.noReturn(): Promise<void>"),
            Some("Promise<void>")
        );
        assert_eq!(
            extract_return_type_from_method_hover("(method) MyClass.sync(): number"),
            Some("number")
        );
        // Complex parameter types shouldn't confuse the parser
        assert_eq!(
            extract_return_type_from_method_hover(
                "(method) MyClass.complex(cb: (x: string) => void): Promise<{ result: boolean }>"
            ),
            Some("Promise<{ result: boolean }>")
        );
        // Non-method hover should return None
        assert_eq!(
            extract_return_type_from_method_hover("(property) foo: string"),
            None
        );
    }

    // ========================================================================
    // Complex Types
    // ========================================================================

    #[test]
    fn test_parse_union_of_objects() {
        let result = parse_type_string("{ type: \"a\" } | { type: \"b\" }");
        match result {
            ResolvedType::Union(types) => {
                assert_eq!(types.len(), 2);
            }
            other => panic!("Expected union, got {:?}", other),
        }
    }

    #[test]
    fn test_parse_union_of_objects_with_trailing_semicolons() {
        // tsrs outputs objects with semicolons: { a: T; b: U; }
        // The trailing semicolon + space before '}' must not break union parsing
        let result = parse_type_string("{ a: string; } | { b: number; }");
        match result {
            ResolvedType::Union(types) => {
                assert_eq!(
                    types.len(),
                    2,
                    "Should parse as union of 2 objects, not merge into one"
                );
            }
            other => panic!("Expected union, got {:?}", other),
        }
    }

    #[test]
    fn test_parse_nested_generic() {
        let result = parse_type_string("Promise<Array<string>>");
        match result {
            ResolvedType::Promise(inner) => match *inner {
                ResolvedType::Array(elem) => {
                    assert_eq!(*elem, ResolvedType::String);
                }
                other => panic!("Expected array, got {:?}", other),
            },
            other => panic!("Expected promise, got {:?}", other),
        }
    }

    #[test]
    fn test_parse_keyof() {
        let result = parse_type_string("keyof User");
        match result {
            ResolvedType::KeyOf(inner) => match *inner {
                ResolvedType::TypeReference { name, .. } => {
                    assert_eq!(name, "User");
                }
                other => panic!("Expected type reference, got {:?}", other),
            },
            other => panic!("Expected keyof, got {:?}", other),
        }
    }

    #[test]
    fn test_parse_typeof() {
        let result = parse_type_string("typeof myVar");
        match result {
            ResolvedType::TypeOf(name) => {
                assert_eq!(name, "myVar");
            }
            other => panic!("Expected typeof, got {:?}", other),
        }
    }
}
