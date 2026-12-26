//! A bounded, request-local map of TypeScript sources. Paths never touch the host filesystem.

use crate::{parser::parse_module, TenetError};
use oxc::allocator::Allocator;
use oxc::parser::ParserReturn;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use thiserror::Error;

pub const MAX_FILES: usize = 256;
pub const MAX_SOURCE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_PATH_BYTES: usize = 512;
pub const MAX_IMPORTS: usize = 4096;

const EXTENSIONS: &[&str] = &[".ts", ".tsx", ".d.ts"];

#[derive(Debug, Error, PartialEq, Eq)]
pub enum RevisionError {
    #[error("More than {MAX_FILES} files")]
    TooManyFiles,
    #[error("More than {MAX_SOURCE_BYTES} source bytes")]
    TooMuchSource,
    #[error("Path exceeds {MAX_PATH_BYTES} bytes")]
    PathTooLong,
    #[error("Invalid TypeScript path: {0}")]
    InvalidPath(String),
    #[error("Path escapes the revision: {0}")]
    OutsideRoot(String),
    #[error("Duplicate file: {0}")]
    DuplicateFile(String),
    #[error("Expected at least one entrypoint")]
    NoEntrypoint,
    #[error("Duplicate entrypoint: {0}")]
    DuplicateEntrypoint(String),
    #[error("Missing file: {0}")]
    MissingFile(String),
    #[error("Expected a relative import: {0}")]
    NonRelativeImport(String),
    #[error("Missing import: {0}")]
    MissingImport(String),
    #[error("Ambiguous import: {0}")]
    AmbiguousImport(String),
}

#[derive(Debug)]
pub struct Revision<'source> {
    files: BTreeMap<String, &'source str>,
    entrypoints: Vec<String>,
}

impl<'source> Revision<'source> {
    pub fn new(
        files: &[(&str, &'source str)],
        entrypoints: &[&str],
    ) -> Result<Self, RevisionError> {
        if files.len() > MAX_FILES {
            return Err(RevisionError::TooManyFiles);
        }
        if entrypoints.is_empty() {
            return Err(RevisionError::NoEntrypoint);
        }

        let mut sources = BTreeMap::new();
        let mut bytes = 0;
        for &(path, source) in files {
            if source.len() > MAX_SOURCE_BYTES - bytes {
                return Err(RevisionError::TooMuchSource);
            }
            bytes += source.len();

            let name = canonical("", path)?;
            if is_directory(path) || !EXTENSIONS.iter().any(|suffix| name.ends_with(suffix)) {
                return Err(RevisionError::InvalidPath(path.into()));
            }
            if sources.insert(name.clone(), source).is_some() {
                return Err(RevisionError::DuplicateFile(name));
            }
        }

        let mut roots = Vec::new();
        for path in entrypoints {
            let name = canonical("", path)?;
            if is_directory(path) || !sources.contains_key(&name) {
                return Err(RevisionError::MissingFile((*path).into()));
            }
            if roots.contains(&name) {
                return Err(RevisionError::DuplicateEntrypoint(name));
            }
            roots.push(name);
        }

        Ok(Self {
            files: sources,
            entrypoints: roots,
        })
    }

    pub fn entrypoints(&self) -> &[String] {
        &self.entrypoints
    }

    pub fn source(&self, canonical_path: &str) -> Option<&'source str> {
        self.files.get(canonical_path).copied()
    }

    pub fn resolve(&self, importer: &str, specifier: &str) -> Result<&str, RevisionError> {
        if importer.len() > MAX_PATH_BYTES || specifier.len() > MAX_PATH_BYTES {
            return Err(RevisionError::PathTooLong);
        }
        if !self.files.contains_key(importer) {
            return Err(RevisionError::MissingFile(importer.into()));
        }
        if !matches!(specifier.split('/').next(), Some("." | "..")) {
            return Err(RevisionError::NonRelativeImport(specifier.into()));
        }

        let parent = importer.rsplit_once('/').map_or("", |(parent, _)| parent);
        let name = canonical(parent, specifier)?;
        let mut candidates = Vec::new();
        if is_directory(specifier) {
            add_index(&mut candidates, &name);
        } else if EXTENSIONS.iter().any(|suffix| name.ends_with(suffix)) {
            candidates.push(name);
        } else {
            let stem = name.strip_suffix(".js").unwrap_or(&name);
            for suffix in EXTENSIONS {
                candidates.push(format!("{stem}{suffix}"));
            }
            if stem == name {
                add_index(&mut candidates, &name);
            }
        }

        let mut found = candidates
            .iter()
            .filter_map(|path| self.files.get_key_value(path));
        let Some((path, _)) = found.next() else {
            return Err(RevisionError::MissingImport(specifier.into()));
        };
        if found.next().is_some() {
            return Err(RevisionError::AmbiguousImport(specifier.into()));
        }
        Ok(path)
    }

    /// Parse each module reachable by static ESM imports and re-exports once.
    /// A complete path graph does not establish that imported symbols exist.
    pub fn parse<'a>(
        &'a self,
        allocator: &'a Allocator,
    ) -> crate::Result<BTreeMap<&'a str, ParserReturn<'a>>> {
        let mut pending: BTreeSet<_> = self.entrypoints.iter().map(String::as_str).collect();
        let mut modules = BTreeMap::new();
        let mut remaining = MAX_IMPORTS;
        while let Some(path) = pending.pop_first() {
            let parsed = parse_module(self.files[path], Path::new(path), allocator)?;
            for (specifier, requests) in &parsed.module_record.requested_modules {
                remaining = remaining.checked_sub(requests.len()).ok_or_else(|| {
                    TenetError::parse_error(path, format!("More than {MAX_IMPORTS} imports"))
                })?;
                if specifier.as_str() == "cloudflare:workers" {
                    continue;
                }
                let target = self
                    .resolve(path, specifier.as_str())
                    .map_err(|error| TenetError::parse_error(path, error.to_string()))?;
                if target != path && !modules.contains_key(target) {
                    pending.insert(target);
                }
            }
            modules.insert(path, parsed);
        }
        Ok(modules)
    }
}

fn add_index(candidates: &mut Vec<String>, directory: &str) {
    let prefix = if directory.is_empty() {
        "index".to_owned()
    } else {
        format!("{directory}/index")
    };
    for suffix in EXTENSIONS {
        candidates.push(format!("{prefix}{suffix}"));
    }
}

fn is_directory(path: &str) -> bool {
    matches!(path.rsplit('/').next(), Some("" | "." | ".."))
}

// Virtual names must have identical semantics on every host, including wasm.
fn canonical(parent: &str, path: &str) -> Result<String, RevisionError> {
    if path.len() > MAX_PATH_BYTES {
        return Err(RevisionError::PathTooLong);
    }
    if path.is_empty()
        || path.starts_with('/')
        || path.contains(['\\', ':', '?', '#', '%'])
        || path.chars().any(char::is_control)
    {
        return Err(RevisionError::InvalidPath(path.into()));
    }

    let mut parts = Vec::new();
    for part in parent.split('/').chain(path.split('/')) {
        match part {
            "" | "." => continue,
            ".." => {
                parts
                    .pop()
                    .ok_or_else(|| RevisionError::OutsideRoot(path.into()))?;
            }
            _ => parts.push(part),
        }
    }
    let name = parts.join("/");
    if name.len() > MAX_PATH_BYTES {
        return Err(RevisionError::PathTooLong);
    }
    Ok(name)
}

#[cfg(test)]
mod tests {
    use super::{RevisionError::*, *};

    #[test]
    fn resolves_from_canonical_entrypoints() {
        let files = [
            ("./src//main.ts", "main"),
            ("types/index.d.ts", "types"),
            ("src/view.tsx", "view"),
            ("index.ts", "root"),
        ];
        let revision = Revision::new(&files, &["src/sub/../main.ts"]).unwrap();
        assert_eq!(revision.entrypoints(), ["src/main.ts"]);
        let main = &revision.entrypoints()[0];
        for (request, target) in [
            ("../types", "types/index.d.ts"),
            ("../types/", "types/index.d.ts"),
            ("./view.js", "src/view.tsx"),
            ("././view", "src/view.tsx"),
            ("..", "index.ts"),
        ] {
            assert_eq!(revision.resolve(main, request), Ok(target));
        }
        assert_eq!(revision.source("src/view.tsx"), Some("view"));
    }

    #[test]
    fn rejects_duplicate_or_missing_inputs() {
        let files = [("a.ts", "one"), ("dir/../a.ts", "two")];
        assert_eq!(
            Revision::new(&files, &["a.ts"]).unwrap_err(),
            DuplicateFile("a.ts".into())
        );
        let files = &files[..1];
        assert_eq!(Revision::new(files, &[]).unwrap_err(), NoEntrypoint);
        assert_eq!(
            Revision::new(files, &["a.ts", "./a.ts"]).unwrap_err(),
            DuplicateEntrypoint("a.ts".into())
        );
        assert_eq!(
            Revision::new(files, &["a"]).unwrap_err(),
            MissingFile("a".into())
        );
    }

    #[test]
    fn refuses_unsafe_or_non_relative_paths() {
        for path in ["/a.ts", "C:/a.ts", "a\\b.ts", "a\0.ts", "a.ts/", "a.json"] {
            assert_eq!(
                Revision::new(&[(path, "")], &[path]).unwrap_err(),
                InvalidPath(path.into())
            );
        }
        let revision = Revision::new(&[("a.ts", "")], &["a.ts"]).unwrap();
        for path in ["../a.ts", "./sub/../../a.ts"] {
            assert_eq!(
                revision.resolve("a.ts", path),
                Err(OutsideRoot(path.into()))
            );
        }
        for path in ["./%2e%2e/a", "./a?raw", "./..\\a"] {
            assert_eq!(
                revision.resolve("a.ts", path),
                Err(InvalidPath(path.into()))
            );
        }
        for path in ["pkg", "/a.ts", "https://example.org/a"] {
            assert_eq!(
                revision.resolve("a.ts", path),
                Err(NonRelativeImport(path.into()))
            );
        }
    }

    #[test]
    fn refuses_to_guess_between_files() {
        let files = [("a.ts", ""), ("a/index.ts", ""), ("a.tsx", "")];
        let revision = Revision::new(&files, &["a.ts"]).unwrap();
        for path in ["./a", "./a.js"] {
            assert_eq!(
                revision.resolve("a.ts", path),
                Err(AmbiguousImport(path.into()))
            );
        }
        assert_eq!(revision.resolve("a.ts", "./a.ts"), Ok("a.ts"));
        assert_eq!(revision.resolve("a.ts", "./a/"), Ok("a/index.ts"));
        assert_eq!(
            revision.resolve("a.ts", "./missing"),
            Err(MissingImport("./missing".into()))
        );
    }

    #[test]
    fn visits_each_reachable_file_once_across_cycles_and_roots() {
        let files = [
            ("a.ts", "import type { B } from './b'; export type A = B;"),
            ("other.ts", "export type { B as Other } from './b.js';"),
            ("b.ts", "import './a'; export type B = string;"),
            ("unused.ts", "import './missing';"),
        ];
        let revision = Revision::new(&files, &["a.ts", "other.ts"]).unwrap();
        let allocator = Allocator::default();
        let modules = revision.parse(&allocator).unwrap();
        assert_eq!(
            modules.keys().copied().collect::<Vec<_>>(),
            ["a.ts", "b.ts", "other.ts"]
        );
    }

    #[test]
    fn imported_declarations_use_ambient_syntax() {
        let files = [
            ("main.ts", "export { Store } from './store';"),
            ("store.d.ts", "export class Store { get value(): string; }"),
        ];
        let revision = Revision::new(&files, &["main.ts"]).unwrap();
        let allocator = Allocator::default();
        let modules = revision.parse(&allocator).unwrap();
        assert!(modules["store.d.ts"]
            .program
            .source_type
            .is_typescript_definition());
        assert!(!modules["main.ts"]
            .program
            .source_type
            .is_typescript_definition());
    }

    #[test]
    fn triple_slash_documentation_does_not_add_dependencies() {
        let source = "/// Store operations
//////////
export type Key = string;
/// <reference path='ignored.ts' />";
        let revision = Revision::new(&[("api.ts", source)], &["api.ts"]).unwrap();
        let allocator = Allocator::default();
        assert_eq!(revision.parse(&allocator).unwrap().len(), 1);
    }

    #[test]
    fn reports_incomplete_dependencies_at_the_importer() {
        for source in [
            "export * from './missing';",
            "export type Value = ;",
            "let x; let x;",
            "import 'pkg';",
            "import('./missing');",
            "type A = import('./missing').A;",
            "import A = require('./missing');",
            "require('./missing');",
            "/// <reference path='./missing.ts' />",
            "/// <reference types='unknown' />\nexport {};",
            "///<amd-dependency path='missing' />",
        ] {
            let files = [
                ("main.ts", "export * from './types';"),
                ("types.ts", source),
            ];
            let revision = Revision::new(&files, &["main.ts"]).unwrap();
            let allocator = Allocator::default();
            let Err(TenetError::ParseError { path, .. }) = revision.parse(&allocator) else {
                panic!("expected a diagnostic for {source}");
            };
            assert_eq!(path, Path::new("types.ts"));
        }
    }

    #[test]
    fn limits_apply_even_to_unused_sources_and_repeated_edges() {
        let files = vec![("a.ts", ""); MAX_FILES + 1];
        assert_eq!(Revision::new(&files, &["a.ts"]).unwrap_err(), TooManyFiles);
        let full = "x".repeat(MAX_SOURCE_BYTES);
        let files = [("a.ts", full.as_str()), ("b.ts", "x")];
        assert_eq!(Revision::new(&files, &["a.ts"]).unwrap_err(), TooMuchSource);
        let revision = Revision::new(&files[..1], &["a.ts"]).unwrap();
        assert_eq!(
            revision.resolve("a.ts", &"x".repeat(MAX_PATH_BYTES + 1)),
            Err(PathTooLong)
        );
        let imports = "import './a';".repeat(MAX_IMPORTS + 1);
        let revision = Revision::new(&[("a.ts", &imports)], &["a.ts"]).unwrap();
        let allocator = Allocator::default();
        let error = revision.parse(&allocator).err().unwrap();
        assert!(error
            .to_string()
            .contains(&format!("{MAX_IMPORTS} imports")));
    }

    #[test]
    fn concurrent_revisions_keep_sources_and_traversal_local() {
        let base = Revision::new(&[("a.ts", "type A = string;")], &["a.ts"]).unwrap();
        let head = Revision::new(&[("a.ts", "type A = number;")], &["a.ts"]).unwrap();
        std::thread::scope(|scope| {
            for (revision, expected) in [(&base, "type A = string;"), (&head, "type A = number;")] {
                scope.spawn(move || {
                    let allocator = Allocator::default();
                    let modules = revision.parse(&allocator).unwrap();
                    assert_eq!(modules["a.ts"].program.source_text, expected);
                });
            }
        });
    }
}
