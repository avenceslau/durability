use crate::error::{Result, TenetError};
use crate::types::SourceSpan;
use oxc::allocator::Allocator;
use oxc::ast::ast::{Expression, Program, TSTypeName, TSTypeQueryExprName};
use oxc::ast::AstKind;
use oxc::parser::{Parser, ParserReturn};
use oxc::semantic::SemanticBuilder;
use oxc::span::{GetSpan, SourceType};
use std::path::Path;

/// The native editor can use a recovered AST alongside its diagnostics.
pub struct ParseResult<'a> {
    pub program: Program<'a>,
    pub errors: Vec<String>,
}

fn parse<'a>(source: &'a str, path: &Path, allocator: &'a Allocator) -> ParserReturn<'a> {
    let source_type = if path.to_string_lossy().ends_with(".d.ts") {
        SourceType::d_ts()
    } else if matches!(
        path.extension().and_then(|ext| ext.to_str()),
        Some("js" | "mjs")
    ) {
        SourceType::mjs()
    } else if path.extension().is_some_and(|ext| ext == "tsx") {
        SourceType::tsx()
    } else {
        SourceType::ts()
    };

    Parser::new(allocator, source, source_type).parse()
}

pub fn parse_typescript<'a>(
    source: &'a str,
    path: &Path,
    allocator: &'a Allocator,
) -> Result<ParseResult<'a>> {
    let result = parse(source, path, allocator);

    let errors: Vec<String> = result.errors.iter().map(|e| e.to_string()).collect();

    if !errors.is_empty() && result.program.body.is_empty() {
        return Err(TenetError::parse_error(path, errors.join("\n")));
    }

    Ok(ParseResult {
        program: result.program,
        errors,
    })
}

/// Parse a module with static ESM dependencies only. Reject recovered syntax and
/// early errors, but leave import resolution and type checking to the consumer.
pub fn parse_module<'a>(
    source: &'a str,
    path: &Path,
    allocator: &'a Allocator,
) -> Result<ParserReturn<'a>> {
    let parsed = parse(source, path, allocator);
    if let Some(error) = parsed.errors.first() {
        return Err(TenetError::parse_error(path, error.to_string()));
    }
    if parsed.panicked {
        return Err(TenetError::parse_error(path, "Incomplete parse"));
    }

    let checked = SemanticBuilder::new()
        .with_check_syntax_error(true)
        .build(&parsed.program);
    if let Some(error) = checked.errors.first() {
        return Err(TenetError::parse_error(path, error.to_string()));
    }

    // These dependencies are not in Oxc's static module requests.
    let unsupported = checked
        .semantic
        .nodes()
        .iter()
        .any(|node| match node.kind() {
            AstKind::ImportExpression(_)
            | AstKind::TSImportType(_)
            | AstKind::TSImportEqualsDeclaration(_) => true,
            AstKind::CallExpression(call) => call.callee.is_specific_id("require"),
            _ => false,
        });
    if unsupported || has_triple_slash_directive(&parsed.program) {
        return Err(TenetError::parse_error(
            path,
            "Only static ESM imports are supported",
        ));
    }
    Ok(parsed)
}

fn has_triple_slash_directive(program: &Program<'_>) -> bool {
    // TypeScript treats triple-slash comments after the first statement as documentation.
    let first_statement = program
        .directives
        .first()
        .map(|directive| directive.span.start)
        .or_else(|| program.body.first().map(|statement| statement.span().start))
        .unwrap_or(u32::MAX);

    for comment in &program.comments {
        if comment.span.start >= first_statement {
            break;
        }
        let text = comment.span.source_text(program.source_text);
        let Some(body) = text.strip_prefix("///") else {
            continue;
        };
        let Some(tag) = body.split_whitespace().next() else {
            continue;
        };
        if tag.eq_ignore_ascii_case("<reference")
            || tag.eq_ignore_ascii_case("<amd-dependency")
            || tag.eq_ignore_ascii_case("<amd-module")
        {
            return true;
        }
    }
    false
}

pub fn type_name(name: &TSTypeName) -> String {
    match name {
        TSTypeName::IdentifierReference(id) => id.name.to_string(),
        TSTypeName::QualifiedName(qualified) => {
            format!("{}.{}", type_name(&qualified.left), qualified.right.name)
        }
        TSTypeName::ThisExpression(_) => "this".to_string(),
    }
}

pub fn type_query_name(name: &TSTypeQueryExprName) -> String {
    match name {
        TSTypeQueryExprName::TSImportType(import) => format!("import({})", import.source.value),
        _ => type_name(name.to_ts_type_name()),
    }
}

pub fn interface_heritage_name(expr: &Expression) -> String {
    match expr {
        Expression::Identifier(id) => id.name.to_string(),
        Expression::StaticMemberExpression(member) => {
            format!(
                "{}.{}",
                interface_heritage_name(&member.object),
                member.property.name
            )
        }
        _ => "unknown".to_string(),
    }
}

pub struct SourcePosition {
    line_start_byte_offsets: Vec<u32>,
}

impl SourcePosition {
    pub fn new(source: &str) -> Self {
        let mut line_start_byte_offsets = vec![0];
        for (i, ch) in source.char_indices() {
            if ch == '\n' {
                line_start_byte_offsets.push((i + 1) as u32);
            }
        }
        Self {
            line_start_byte_offsets,
        }
    }

    /// Returns (line, byte column), both zero-based for the native checker.
    pub fn offset_to_position(&self, byte_offset: u32) -> (u32, u32) {
        let line = match self.line_start_byte_offsets.binary_search(&byte_offset) {
            Ok(exact) => exact,
            Err(insert_pos) => insert_pos.saturating_sub(1),
        };
        let line_start = self.line_start_byte_offsets[line];
        let column = byte_offset - line_start;
        (line as u32, column)
    }

    pub fn source_span(&self, offset: u32) -> SourceSpan {
        let (line, column) = self.offset_to_position(offset);
        SourceSpan::new(line + 1, column + 1)
    }
}
