use crate::error::{Result, TenetError};
use crate::types::SourceSpan;
use oxc::allocator::Allocator;
use oxc::ast::{ast::Program, AstKind};
use oxc::parser::{Parser, ParserReturn};
use oxc::semantic::SemanticBuilder;
use oxc::span::SourceType;
use std::path::Path;

/// The native editor can use a recovered AST alongside its diagnostics.
pub struct ParseResult<'a> {
    pub program: Program<'a>,
    pub errors: Vec<String>,
}

fn parse<'a>(source: &'a str, path: &Path, allocator: &'a Allocator) -> ParserReturn<'a> {
    let source_type = if path.extension().is_some_and(|ext| ext == "tsx") {
        SourceType::tsx()
    } else {
        SourceType::ts()
    };

    Parser::new(allocator, source, source_type).parse()
}

/// Parses TypeScript source code into an AST.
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
    if unsupported
        || parsed
            .program
            .comments
            .iter()
            .any(|comment| comment.span.source_text(source).starts_with("///"))
    {
        return Err(TenetError::parse_error(
            path,
            "Only static ESM imports are supported",
        ));
    }
    Ok(parsed)
}

/// Byte offsets of line starts shared by the source and declaration visitors.
pub struct SourcePosition {
    line_starts: Vec<u32>,
}

impl SourcePosition {
    pub fn new(source: &str) -> Self {
        let mut line_starts = vec![0];
        for (i, ch) in source.char_indices() {
            if ch == '\n' {
                line_starts.push((i + 1) as u32);
            }
        }
        Self { line_starts }
    }

    /// Convert a byte offset to (line, column) where both are 0-based.
    pub fn offset_to_position(&self, offset: u32) -> (u32, u32) {
        let line = match self.line_starts.binary_search(&offset) {
            Ok(exact) => exact,
            Err(insert_pos) => insert_pos.saturating_sub(1),
        };
        let line_start = self.line_starts[line];
        let column = offset - line_start;
        (line as u32, column)
    }

    pub fn source_span(&self, offset: u32) -> SourceSpan {
        let (line, column) = self.offset_to_position(offset);
        SourceSpan::new(line + 1, column + 1)
    }
}
