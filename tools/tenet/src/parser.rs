//! File discovery and TypeScript parsing using oxc.

use crate::error::{Result, TenetError};
use glob::Pattern;
use oxc::allocator::Allocator;
use oxc::parser::Parser;
use oxc::span::SourceType;
use std::path::{Path, PathBuf};
use walkdir::WalkDir;

/// Represents a parsed TypeScript file.
pub struct ParsedFile {
    pub path: PathBuf,
    pub relative_path: String,
    pub source: String,
}

/// Discovers all TypeScript files in a directory.
pub fn discover_typescript_files(dir: &Path) -> Result<Vec<PathBuf>> {
    discover_typescript_files_with_ignore(dir, &[])
}

/// Discovers all TypeScript files in a directory, excluding files matching ignore patterns.
///
/// # Arguments
/// * `dir` - Directory to search in
/// * `ignore_patterns` - Glob patterns to exclude (e.g., "**/*.test.ts", "**/generated/**")
pub fn discover_typescript_files_with_ignore(
    dir: &Path,
    ignore_patterns: &[String],
) -> Result<Vec<PathBuf>> {
    let files = discover_files_with_ignore(dir, ignore_patterns, |path| {
        is_typescript_file(path) && !is_declaration_file(path)
    })?;

    if files.is_empty() {
        return Err(TenetError::no_typescript_files(dir));
    }

    Ok(files)
}

/// Discovers TypeScript declaration files (`.d.ts`) in a directory.
///
/// Unlike [`discover_typescript_files_with_ignore`], this returns *only* `.d.ts`
/// files and does not error when none are found (declaration files are
/// optional). It exists so the interface→binding map builder can read ambient
/// `Env`/stub declarations — e.g. wrangler-generated `worker-configuration.d.ts`
/// or the common `env.d.ts` convention — which the main analysis loop skips.
pub fn discover_declaration_files_with_ignore(
    dir: &Path,
    ignore_patterns: &[String],
) -> Result<Vec<PathBuf>> {
    discover_files_with_ignore(dir, ignore_patterns, is_declaration_file)
}

/// Walk `dir` and collect files matching `accept`, honoring ignore patterns and
/// skipping `node_modules`. Returns an empty vec (not an error) when nothing
/// matches; callers decide whether emptiness is an error.
fn discover_files_with_ignore(
    dir: &Path,
    ignore_patterns: &[String],
    accept: impl Fn(&Path) -> bool,
) -> Result<Vec<PathBuf>> {
    if !dir.exists() {
        return Err(TenetError::directory_not_found(dir));
    }

    // Compile ignore patterns
    let compiled_patterns: Vec<Pattern> = ignore_patterns
        .iter()
        .filter_map(|p| Pattern::new(p).ok())
        .collect();

    let mut files = Vec::new();

    // Prune node_modules instead of filtering its files afterwards: with
    // follow_links, pnpm's symlinked dependencies make the full walk of a
    // single package visit hundreds of thousands of entries.
    for entry in WalkDir::new(dir)
        .follow_links(true)
        .into_iter()
        .filter_entry(|e| e.depth() == 0 || e.file_name() != "node_modules")
        .filter_map(|e| e.ok())
    {
        let path = entry.path();

        if is_in_node_modules(path) || !accept(path) {
            continue;
        }

        // Check if path matches any ignore pattern
        if should_ignore(path, dir, &compiled_patterns) {
            continue;
        }

        files.push(path.to_path_buf());
    }

    Ok(files)
}

/// Returns whether `dir` contains at least one analyzable TypeScript file.
///
/// Uses the exact selection rules of [`discover_typescript_files_with_ignore`]
/// (a `.ts`/`.tsx` file that is not a `.d.ts`, not under `node_modules`, and not
/// matched by `ignore_patterns`) but never errors on an empty result. Used by
/// monorepo package selection to skip non-TypeScript Workers (e.g. Python
/// Workers, which carry a wrangler config but no `.ts` sources) instead of
/// aborting the whole run.
pub fn has_typescript_files(dir: &Path, ignore_patterns: &[String]) -> bool {
    discover_files_with_ignore(dir, ignore_patterns, |path| {
        is_typescript_file(path) && !is_declaration_file(path)
    })
    .map(|files| !files.is_empty())
    .unwrap_or(false)
}

/// Checks if a file should be ignored based on patterns.
fn should_ignore(path: &Path, base_dir: &Path, patterns: &[Pattern]) -> bool {
    if patterns.is_empty() {
        return false;
    }

    // Get path relative to base directory for pattern matching
    let relative_path = match path.strip_prefix(base_dir) {
        Ok(rel) => rel.to_string_lossy().to_string(),
        Err(_) => path.to_string_lossy().to_string(),
    };

    // Check if any pattern matches
    patterns
        .iter()
        .any(|pattern| pattern.matches(&relative_path))
}

/// Checks if a path is a TypeScript file.
pub(crate) fn is_typescript_file(path: &Path) -> bool {
    path.extension()
        .map(|ext| ext == "ts" || ext == "tsx")
        .unwrap_or(false)
}

/// Checks if a path is a declaration file (.d.ts).
pub(crate) fn is_declaration_file(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.ends_with(".d.ts"))
        .unwrap_or(false)
}

/// Checks if a path is inside node_modules.
fn is_in_node_modules(path: &Path) -> bool {
    path.components().any(|c| c.as_os_str() == "node_modules")
}

/// Reads and parses a TypeScript file.
pub fn read_file(path: &Path, base_dir: &Path) -> Result<ParsedFile> {
    let source = std::fs::read_to_string(path).map_err(|e| TenetError::read_file(path, e))?;

    let relative_path = path
        .strip_prefix(base_dir)
        .unwrap_or(path)
        .to_string_lossy()
        .to_string();

    Ok(ParsedFile {
        path: path.to_path_buf(),
        relative_path,
        source,
    })
}

/// Parse result containing the AST and allocator.
pub struct ParseResult<'a> {
    pub program: oxc::ast::ast::Program<'a>,
    pub errors: Vec<String>,
}

/// Parses TypeScript source code into an AST.
pub fn parse_typescript<'a>(
    source: &'a str,
    path: &Path,
    allocator: &'a Allocator,
) -> Result<ParseResult<'a>> {
    let source_type = if path.extension().map(|e| e == "tsx").unwrap_or(false) {
        SourceType::tsx()
    } else {
        SourceType::ts()
    };

    let parser = Parser::new(allocator, source, source_type);
    let result = parser.parse();

    let errors: Vec<String> = result.errors.iter().map(|e| e.to_string()).collect();

    if !errors.is_empty() && result.program.body.is_empty() {
        return Err(TenetError::parse_error(path, errors.join("\n")));
    }

    Ok(ParseResult {
        program: result.program,
        errors,
    })
}

/// Resolves an import path relative to a source file.
pub fn resolve_import_path(
    import_path: &str,
    source_file: &Path,
    base_dir: &Path,
) -> Option<PathBuf> {
    // Skip external packages
    if !import_path.starts_with('.') && !import_path.starts_with('/') {
        return None;
    }

    let source_dir = source_file.parent()?;
    let resolved = source_dir.join(import_path);

    // Try various extensions
    let extensions = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"];

    for ext in &extensions {
        let with_ext = if ext.is_empty() {
            resolved.clone()
        } else if let Some(stripped) = ext.strip_prefix('/') {
            resolved.join(stripped)
        } else {
            PathBuf::from(format!("{}{}", resolved.display(), ext))
        };

        if with_ext.exists() {
            // Normalize to be relative to base_dir
            return Some(with_ext);
        }
    }

    // Try to find in base_dir if it's an absolute-style path
    if let Some(abs_rel) = import_path.strip_prefix('/') {
        let abs_path = base_dir.join(abs_rel);
        for ext in &extensions {
            let with_ext = if ext.is_empty() {
                abs_path.clone()
            } else if let Some(stripped) = ext.strip_prefix('/') {
                abs_path.join(stripped)
            } else {
                PathBuf::from(format!("{}{}", abs_path.display(), ext))
            };

            if with_ext.exists() {
                return Some(with_ext);
            }
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_typescript_file() {
        assert!(is_typescript_file(Path::new("foo.ts")));
        assert!(is_typescript_file(Path::new("foo.tsx")));
        assert!(!is_typescript_file(Path::new("foo.js")));
        assert!(!is_typescript_file(Path::new("foo.json")));
    }

    #[test]
    fn test_is_declaration_file() {
        assert!(is_declaration_file(Path::new("foo.d.ts")));
        assert!(!is_declaration_file(Path::new("foo.ts")));
    }

    #[test]
    fn test_is_in_node_modules() {
        assert!(is_in_node_modules(Path::new("node_modules/foo/bar.ts")));
        assert!(is_in_node_modules(Path::new("src/node_modules/foo.ts")));
        assert!(!is_in_node_modules(Path::new("src/foo.ts")));
    }

    #[test]
    fn test_declaration_discovery_is_separate_from_source_discovery() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("index.ts"), "export {};").unwrap();
        std::fs::write(root.join("worker-configuration.d.ts"), "export {};").unwrap();

        let names = |paths: Vec<PathBuf>| -> Vec<String> {
            let mut v: Vec<String> = paths
                .iter()
                .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
                .collect();
            v.sort();
            v
        };

        // The main source walk excludes `.d.ts`.
        let source = discover_typescript_files_with_ignore(root, &[]).unwrap();
        assert_eq!(names(source), vec!["index.ts".to_string()]);

        // The declaration walk returns only `.d.ts` files.
        let decls = discover_declaration_files_with_ignore(root, &[]).unwrap();
        assert_eq!(names(decls), vec!["worker-configuration.d.ts".to_string()]);
    }

    #[test]
    fn test_declaration_discovery_empty_is_not_an_error() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("index.ts"), "export {};").unwrap();
        // No `.d.ts` files present -> Ok(empty), not an error.
        let decls = discover_declaration_files_with_ignore(dir.path(), &[]).unwrap();
        assert!(decls.is_empty());
    }

    #[test]
    fn test_has_typescript_files() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        std::fs::create_dir_all(&src).unwrap();

        // Only a Python source: not analyzable.
        std::fs::write(src.join("index.py"), "print('hi')").unwrap();
        assert!(!has_typescript_files(dir.path(), &[]));

        // Add a TypeScript source: now analyzable.
        std::fs::write(src.join("index.ts"), "export const x = 1;").unwrap();
        assert!(has_typescript_files(dir.path(), &[]));

        // Excluding that file makes the directory non-analyzable again.
        assert!(!has_typescript_files(
            dir.path(),
            &["**/index.ts".to_string()]
        ));

        // A missing directory is not analyzable (and does not panic).
        assert!(!has_typescript_files(&dir.path().join("nope"), &[]));
    }
}
