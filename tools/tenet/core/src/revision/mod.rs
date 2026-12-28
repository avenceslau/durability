mod registry;
mod signatures;

pub use registry::RpcSurface;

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

const EXTENSIONS: &[&str] = &[".ts", ".tsx", ".d.ts", ".js", ".mjs"];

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
    packages: BTreeMap<String, BTreeMap<String, String>>,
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
            packages: BTreeMap::new(),
        })
    }

    pub fn register_resolved_bare_import(
        &mut self,
        importer: &str,
        specifier: &str,
        project_target: &str,
    ) -> Result<(), RevisionError> {
        for path in [importer, project_target] {
            if !self.files.contains_key(path) {
                return Err(RevisionError::MissingFile(path.into()));
            }
        }
        canonical("", specifier)?;
        if specifier
            .split('/')
            .any(|part| matches!(part, "" | "." | ".."))
        {
            return Err(RevisionError::InvalidPath(specifier.into()));
        }
        let imports = self.packages.entry(importer.into()).or_default();
        if imports.contains_key(specifier) {
            return Err(RevisionError::AmbiguousImport(specifier.into()));
        }
        imports.insert(specifier.into(), project_target.into());
        Ok(())
    }

    pub fn entrypoints(&self) -> &[String] {
        &self.entrypoints
    }

    pub fn source(&self, canonical_path: &str) -> Option<&'source str> {
        self.files.get(canonical_path).copied()
    }

    pub fn import_candidates(
        &self,
        importer: &str,
        specifier: &str,
    ) -> Result<Vec<String>, RevisionError> {
        if importer.len() > MAX_PATH_BYTES || specifier.len() > MAX_PATH_BYTES {
            return Err(RevisionError::PathTooLong);
        }
        if !self.files.contains_key(importer) {
            return Err(RevisionError::MissingFile(importer.into()));
        }
        if let Some(target) = self
            .packages
            .get(importer)
            .and_then(|imports| imports.get(specifier))
        {
            return Ok(vec![target.clone()]);
        }
        if !matches!(specifier.split('/').next(), Some("." | "..")) {
            return Err(RevisionError::NonRelativeImport(specifier.into()));
        }

        let parent = importer.rsplit_once('/').map_or("", |(parent, _)| parent);
        let name = canonical(parent, specifier)?;
        let mut candidates = Vec::new();
        if is_directory(specifier) {
            add_index(&mut candidates, &name);
        } else if let Some(stem) = name.strip_suffix(".js") {
            for suffix in [".ts", ".tsx", ".d.ts", ".js"] {
                candidates.push(format!("{stem}{suffix}"));
            }
        } else if EXTENSIONS.iter().any(|suffix| name.ends_with(suffix)) {
            candidates.push(name);
        } else {
            for suffix in EXTENSIONS {
                candidates.push(format!("{name}{suffix}"));
            }
            add_index(&mut candidates, &name);
        }

        Ok(candidates)
    }

    pub fn resolve(&self, importer: &str, specifier: &str) -> Result<&str, RevisionError> {
        let candidates = self.import_candidates(importer, specifier)?;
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
mod tests;
