//! TypeScript type string parser.
//!
//! This module parses TypeScript type strings (as returned by LSP hover)
//! into `ResolvedType` structures for comparison.
//!
//! # Supported Syntax
//!
//! - Primitives: `string`, `number`, `boolean`, `null`, `undefined`,
//!   `void`, `never`, `any`, `unknown`, `bigint`, `symbol`
//! - Objects: `{ prop: type; prop2?: type2 }`
//! - Arrays: `type[]`, `Array<type>`, `readonly type[]`
//! - Tuples: `[type1, type2]`, `[type1, ...type2[]]`
//! - Unions: `type1 | type2`
//! - Intersections: `type1 & type2`
//! - Literals: `"foo"`, `42`, `true`, `false`
//! - Functions: `(arg: type) => returnType`
//! - References: `TypeName`, `TypeName<arg1, arg2>`

use crate::types::{
    FunctionType, IndexSignature, ObjectProperty, ObjectType, Parameter, ResolvedType, TupleElement,
};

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

/// Parse a TypeScript type string into a ResolvedType.
///
/// # Fallback Behavior
///
/// Unrecognized patterns are returned as `TypeReference` with the
/// original string as the name. This ensures we never fail completely.
pub fn parse_type_string(input: &str) -> ResolvedType {
    let input = input.trim();
    if input.is_empty() {
        return ResolvedType::Unknown;
    }

    let mut parser = TypeParser::new(input);
    parser.parse_type()
}

/// Internal parser state.
struct TypeParser<'a> {
    input: &'a str,
    pos: usize,
}

impl<'a> TypeParser<'a> {
    fn new(input: &'a str) -> Self {
        Self { input, pos: 0 }
    }

    /// Get remaining input from current position.
    fn remaining(&self) -> &'a str {
        &self.input[self.pos..]
    }

    /// Peek at the next character.
    fn peek(&self) -> Option<char> {
        self.remaining().chars().next()
    }

    /// Peek at the next n characters.
    fn peek_str(&self, n: usize) -> &str {
        let remaining = self.remaining();
        &remaining[..n.min(remaining.len())]
    }

    /// Skip whitespace.
    fn skip_ws(&mut self) {
        while let Some(c) = self.peek() {
            if c.is_whitespace() {
                self.pos += c.len_utf8();
            } else {
                break;
            }
        }
    }

    /// Check if we're at the end.
    fn at_end(&self) -> bool {
        self.pos >= self.input.len()
    }

    /// Consume a character.
    fn consume(&mut self) -> Option<char> {
        let c = self.peek()?;
        self.pos += c.len_utf8();
        Some(c)
    }

    /// Consume if the next character matches.
    fn consume_if(&mut self, expected: char) -> bool {
        if self.peek() == Some(expected) {
            self.consume();
            true
        } else {
            false
        }
    }

    /// Consume if the next string matches.
    fn consume_str(&mut self, expected: &str) -> bool {
        if self.remaining().starts_with(expected) {
            self.pos += expected.len();
            true
        } else {
            false
        }
    }

    /// Parse a complete type (union at top level).
    fn parse_type(&mut self) -> ResolvedType {
        self.parse_union_type()
    }

    /// Parse union type: `type1 | type2 | ...`
    fn parse_union_type(&mut self) -> ResolvedType {
        let mut types = vec![self.parse_intersection_type()];

        loop {
            self.skip_ws();
            if !self.consume_str(" | ") && !self.consume_if('|') {
                break;
            }
            self.skip_ws();
            types.push(self.parse_intersection_type());
        }

        if types.len() == 1 {
            types.pop().unwrap()
        } else {
            ResolvedType::Union(types)
        }
    }

    /// Parse intersection type: `type1 & type2 & ...`
    fn parse_intersection_type(&mut self) -> ResolvedType {
        let mut types = vec![self.parse_postfix_type()];

        loop {
            self.skip_ws();
            if !self.consume_str(" & ") && !self.consume_if('&') {
                break;
            }
            self.skip_ws();
            types.push(self.parse_postfix_type());
        }

        if types.len() == 1 {
            types.pop().unwrap()
        } else {
            ResolvedType::Intersection(types)
        }
    }

    /// Parse postfix type operations (arrays and indexed access).
    fn parse_postfix_type(&mut self) -> ResolvedType {
        let mut ty = self.parse_primary_type();

        // Handle array suffix: `type[]` or `type[][]`
        loop {
            // Relies on the type checker printing indexed access without whitespace
            // (`(typeof X)[number]`), so a `[` after whitespace is taken as the next
            // object member's index signature.
            if self.peek() == Some('[') && self.peek_str(2) != "[]" {
                self.consume();
                let index_type = self.parse_type();
                self.skip_ws();
                self.consume_if(']');
                ty = ResolvedType::IndexAccess {
                    object_type: Box::new(ty),
                    index_type: Box::new(index_type),
                };
                continue;
            }
            self.skip_ws();
            if self.consume_str("[]") {
                ty = ResolvedType::Array(Box::new(ty));
            } else {
                break;
            }
        }

        ty
    }

    /// Parse primary types.
    fn parse_primary_type(&mut self) -> ResolvedType {
        self.skip_ws();

        // Check for parenthesized type or function type
        if self.peek() == Some('(') {
            return self.parse_paren_or_function();
        }

        // Check for tuple type
        if self.peek() == Some('[') {
            return self.parse_tuple();
        }

        // Check for object type
        if self.peek() == Some('{') {
            return self.parse_object();
        }

        // Check for string literal
        if self.peek() == Some('"') || self.peek() == Some('\'') {
            return self.parse_string_literal();
        }

        // Check for template literal type
        if self.peek() == Some('`') {
            return self.parse_template_literal();
        }

        // Check for readonly prefix
        if self.consume_str("readonly ") {
            self.skip_ws();
            let inner = self.parse_primary_type();
            return ResolvedType::Readonly(Box::new(inner));
        }

        // Check for keyof
        if self.consume_str("keyof ") {
            self.skip_ws();
            let inner = self.parse_primary_type();
            return ResolvedType::KeyOf(Box::new(inner));
        }

        // Check for typeof
        if self.consume_str("typeof ") {
            self.skip_ws();
            let name = self.parse_identifier();
            return ResolvedType::TypeOf(name);
        }

        // Check for infer
        if self.consume_str("infer ") {
            self.skip_ws();
            let name = self.parse_identifier();
            return ResolvedType::Infer(name);
        }

        // Check for number literal (including negative)
        if let Some(c) = self.peek() {
            if c.is_ascii_digit()
                || (c == '-'
                    && self
                        .peek_str(2)
                        .chars()
                        .nth(1)
                        .is_some_and(|c| c.is_ascii_digit()))
            {
                return self.parse_number_literal();
            }
        }

        // Parse identifier (could be primitive, reference, or boolean literal)
        self.parse_identifier_or_reference()
    }

    /// Parse parenthesized type or function type.
    fn parse_paren_or_function(&mut self) -> ResolvedType {
        // Save position in case we need to backtrack
        let start_pos = self.pos;

        self.consume(); // consume '('
        self.skip_ws();

        // Try to parse as function parameters
        let params = self.try_parse_function_params();

        self.skip_ws();
        if self.consume_if(')') {
            self.skip_ws();
            // Check for arrow
            if self.consume_str("=>") {
                self.skip_ws();
                let return_type = self.parse_type();
                return ResolvedType::Function(Box::new(FunctionType {
                    type_parameters: vec![],
                    parameters: params,
                    return_type: Some(Box::new(return_type)),
                }));
            }
        }

        // Not a function, backtrack and parse as parenthesized type
        self.pos = start_pos;
        self.consume(); // consume '('
        self.skip_ws();
        let inner = self.parse_type();
        self.skip_ws();
        self.consume_if(')');
        inner
    }

    /// Try to parse function parameters.
    fn try_parse_function_params(&mut self) -> Vec<Parameter> {
        let mut params = Vec::new();

        if self.peek() == Some(')') {
            return params;
        }

        loop {
            self.skip_ws();

            let rest = self.consume_str("...");
            let name = self.parse_identifier();

            if name.is_empty() {
                break;
            }

            self.skip_ws();
            let optional = self.consume_if('?');
            self.skip_ws();

            let type_ = if self.consume_if(':') {
                self.skip_ws();
                Some(self.parse_type())
            } else {
                None
            };

            params.push(Parameter {
                name,
                type_,
                optional,
                rest,
                span: None, // type checker hover types don't have source spans
            });

            self.skip_ws();
            if !self.consume_if(',') {
                break;
            }
        }

        params
    }

    /// Parse tuple type: `[type1, type2, ...]`
    fn parse_tuple(&mut self) -> ResolvedType {
        self.consume(); // consume '['
        self.skip_ws();

        let mut elements = Vec::new();

        while self.peek() != Some(']') && !self.at_end() {
            self.skip_ws();

            let rest = self.consume_str("...");

            // Try to parse labeled element: `name: type` or `name?: type`
            let start_pos = self.pos;
            let maybe_label = self.parse_identifier();
            self.skip_ws();

            let (label, optional, type_) = if !maybe_label.is_empty()
                && (self.peek() == Some(':') || self.peek() == Some('?'))
            {
                let opt = self.consume_if('?');
                if self.consume_if(':') {
                    self.skip_ws();
                    let ty = self.parse_type();
                    (Some(maybe_label), opt, ty)
                } else {
                    // Backtrack - not a labeled element
                    self.pos = start_pos;
                    let ty = self.parse_type();
                    (None, false, ty)
                }
            } else {
                // Backtrack - not a labeled element
                self.pos = start_pos;
                let ty = self.parse_type();
                (None, false, ty)
            };

            elements.push(TupleElement {
                type_,
                optional,
                rest,
                label,
            });

            self.skip_ws();
            if !self.consume_if(',') {
                break;
            }
        }

        self.skip_ws();
        self.consume_if(']');

        ResolvedType::Tuple(elements)
    }

    /// Parse object type: `{ prop: type; ... }`
    fn parse_object(&mut self) -> ResolvedType {
        self.consume(); // consume '{'
        self.skip_ws();

        let mut properties = Vec::new();
        let mut index_signature = None;
        let mut call_signatures = Vec::new();
        let mut construct_signatures = Vec::new();

        while self.peek() != Some('}') && !self.at_end() {
            self.skip_ws();

            // Check for index signature: [key: KeyType]: ValueType
            if self.peek() == Some('[') {
                self.consume();
                self.skip_ws();
                let key_name = self.parse_identifier();
                self.skip_ws();
                self.consume_if(':');
                self.skip_ws();
                let key_type = self.parse_type();
                self.skip_ws();
                self.consume_if(']');
                self.skip_ws();
                self.consume_if(':');
                self.skip_ws();
                let value_type = self.parse_type();

                index_signature = Some(Box::new(IndexSignature {
                    key_type: Box::new(key_type),
                    value_type: Box::new(value_type),
                    readonly: false,
                }));

                // Also store as a property for compatibility
                properties.push(ObjectProperty {
                    name: format!("[{}]", key_name),
                    type_: *index_signature.as_ref().unwrap().value_type.clone(),
                    optional: false,
                    readonly: false,
                    span: None, // type checker hover types don't have source spans
                });
            }
            // Check for call signature: (params): ReturnType
            else if self.peek() == Some('(') {
                let func = self.parse_paren_or_function();
                if let ResolvedType::Function(f) = func {
                    call_signatures.push(*f);
                }
            }
            // Check for construct signature: new (params): ReturnType
            else if self.consume_str("new ") {
                self.skip_ws();
                if self.peek() == Some('(') {
                    let func = self.parse_paren_or_function();
                    if let ResolvedType::Function(f) = func {
                        construct_signatures.push(*f);
                    }
                }
            }
            // Regular property
            else {
                let readonly = self.consume_str("readonly ");
                self.skip_ws();

                let name = self.parse_property_name();
                if name.is_empty() {
                    // Skip invalid character
                    self.consume();
                    continue;
                }

                self.skip_ws();
                let optional = self.consume_if('?');
                self.skip_ws();

                if self.consume_if(':') {
                    self.skip_ws();
                    let type_ = self.parse_type();

                    properties.push(ObjectProperty {
                        name,
                        type_,
                        optional,
                        readonly,
                        span: None, // type checker hover types don't have source spans
                    });
                } else if self.peek() == Some('(') {
                    // Method shorthand: methodName(params): ReturnType
                    let func = self.parse_paren_or_function();
                    properties.push(ObjectProperty {
                        name,
                        type_: func,
                        optional,
                        readonly,
                        span: None, // type checker hover types don't have source spans
                    });
                }
            }

            self.skip_ws();
            // Consume separator (semicolon or comma)
            self.consume_if(';');
            self.consume_if(',');
            // Skip whitespace before next iteration's condition check
            // This is important for correctly detecting '}' after trailing separators
            self.skip_ws();
        }

        self.skip_ws();
        self.consume_if('}');

        ResolvedType::Object(Box::new(ObjectType {
            properties,
            index_signature,
            call_signatures,
            construct_signatures,
        }))
    }

    /// Parse a property name (identifier or string literal).
    fn parse_property_name(&mut self) -> String {
        if self.peek() == Some('"') || self.peek() == Some('\'') {
            if let ResolvedType::StringLiteral(s) = self.parse_string_literal() {
                return s;
            }
        }
        self.parse_identifier()
    }

    /// Parse string literal type: `"value"` or `'value'`
    fn parse_string_literal(&mut self) -> ResolvedType {
        let quote = self.consume().unwrap();
        let mut value = String::new();

        while let Some(c) = self.peek() {
            if c == quote {
                self.consume();
                break;
            }
            if c == '\\' {
                self.consume();
                if let Some(escaped) = self.consume() {
                    match escaped {
                        'n' => value.push('\n'),
                        't' => value.push('\t'),
                        'r' => value.push('\r'),
                        '\\' => value.push('\\'),
                        '"' => value.push('"'),
                        '\'' => value.push('\''),
                        _ => {
                            value.push('\\');
                            value.push(escaped);
                        }
                    }
                }
            } else {
                value.push(c);
                self.consume();
            }
        }

        ResolvedType::StringLiteral(value)
    }

    /// Parse template literal type: `` `prefix${Type}suffix` ``
    fn parse_template_literal(&mut self) -> ResolvedType {
        self.consume(); // consume '`'

        let mut quasis = Vec::new();
        let mut types = Vec::new();
        let mut current_quasi = String::new();

        while let Some(c) = self.peek() {
            if c == '`' {
                self.consume();
                break;
            }
            if c == '$' && self.peek_str(2) == "${" {
                self.consume(); // $
                self.consume(); // {
                quasis.push(std::mem::take(&mut current_quasi));
                let type_ = self.parse_type();
                types.push(type_);
                self.skip_ws();
                self.consume_if('}');
            } else {
                current_quasi.push(c);
                self.consume();
            }
        }

        quasis.push(current_quasi);

        ResolvedType::TemplateLiteral { quasis, types }
    }

    /// Parse number literal.
    fn parse_number_literal(&mut self) -> ResolvedType {
        let mut value = String::new();

        // Handle negative sign
        if self.consume_if('-') {
            value.push('-');
        }

        while let Some(c) = self.peek() {
            if c.is_ascii_digit() || c == '.' || c == 'e' || c == 'E' || c == '+' || c == '-' {
                // Don't consume +/- unless it's part of scientific notation
                if (c == '+' || c == '-') && !value.ends_with('e') && !value.ends_with('E') {
                    break;
                }
                value.push(c);
                self.consume();
            } else {
                break;
            }
        }

        ResolvedType::NumberLiteral(value)
    }

    /// Parse an identifier.
    fn parse_identifier(&mut self) -> String {
        let mut name = String::new();

        while let Some(c) = self.peek() {
            if c.is_alphanumeric() || c == '_' || c == '$' {
                name.push(c);
                self.consume();
            } else if c == '.' && !name.is_empty() {
                // Handle qualified names like `Types.Foo`
                name.push(c);
                self.consume();
            } else {
                break;
            }
        }

        name
    }

    /// Parse identifier or type reference (including primitives).
    fn parse_identifier_or_reference(&mut self) -> ResolvedType {
        let name = self.parse_identifier();

        if name.is_empty() {
            // Fallback - return unknown for unparseable content
            return ResolvedType::Unknown;
        }

        // Check for primitives and special types
        match name.as_str() {
            "string" => return ResolvedType::String,
            "number" => return ResolvedType::Number,
            "boolean" => return ResolvedType::Boolean,
            "null" => return ResolvedType::Null,
            "undefined" => return ResolvedType::Undefined,
            "void" => return ResolvedType::Void,
            "never" => return ResolvedType::Never,
            "any" => return ResolvedType::Any,
            "unknown" => return ResolvedType::Unknown,
            "bigint" => return ResolvedType::BigInt,
            "symbol" => return ResolvedType::Symbol,
            "true" => return ResolvedType::BooleanLiteral(true),
            "false" => return ResolvedType::BooleanLiteral(false),
            "this" => return ResolvedType::This,
            _ => {}
        }

        self.skip_ws();

        // Check for type arguments
        if self.peek() == Some('<') {
            let type_args = self.parse_type_arguments();

            // Handle special built-in generic types
            match name.as_str() {
                "Array" | "ReadonlyArray" => {
                    if let Some(first) = type_args.first() {
                        if name == "ReadonlyArray" {
                            return ResolvedType::Readonly(Box::new(ResolvedType::Array(
                                Box::new(first.clone()),
                            )));
                        }
                        return ResolvedType::Array(Box::new(first.clone()));
                    }
                }
                "Promise" => {
                    if let Some(first) = type_args.first() {
                        return ResolvedType::Promise(Box::new(first.clone()));
                    }
                }
                _ => {}
            }

            return ResolvedType::TypeReference {
                name,
                type_arguments: type_args,
            };
        }

        ResolvedType::TypeReference {
            name,
            type_arguments: vec![],
        }
    }

    /// Parse type arguments: `<Type1, Type2, ...>`
    fn parse_type_arguments(&mut self) -> Vec<ResolvedType> {
        let mut args = Vec::new();

        if !self.consume_if('<') {
            return args;
        }

        // Track angle bracket nesting
        let mut depth = 1;
        let start_pos = self.pos;
        let mut arg_start = self.pos;

        while depth > 0 && !self.at_end() {
            self.skip_ws();

            match self.peek() {
                Some('<') => {
                    depth += 1;
                    self.consume();
                }
                Some('>') => {
                    depth -= 1;
                    if depth == 0 {
                        // Parse the last argument
                        if self.pos > arg_start {
                            let arg_str = &self.input[arg_start..self.pos];
                            let mut arg_parser = TypeParser::new(arg_str.trim());
                            args.push(arg_parser.parse_type());
                        }
                        self.consume();
                    } else {
                        self.consume();
                    }
                }
                Some(',') if depth == 1 => {
                    // Parse the current argument
                    let arg_str = &self.input[arg_start..self.pos];
                    let mut arg_parser = TypeParser::new(arg_str.trim());
                    args.push(arg_parser.parse_type());
                    self.consume();
                    self.skip_ws();
                    arg_start = self.pos;
                }
                Some(_) => {
                    self.consume();
                }
                None => break,
            }
        }

        // If we didn't close properly, reset
        if depth != 0 {
            self.pos = start_pos;
            return vec![];
        }

        args
    }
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
                assert_eq!(names, ["hint", "verbose", "[key]"]);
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
